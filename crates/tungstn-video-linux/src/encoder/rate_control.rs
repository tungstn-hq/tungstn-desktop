use cros_codecs::encoder::{RateControl, Tunings};

/// Give VA-API a one-frame rate-control budget and room for driver/bitstream
/// overhead. The driver can raise QP under load while capture keeps its frame rate.
pub(super) fn realtime_tunings(bitrate_bps: u64, framerate: u32) -> Tunings {
    // Callers validate a nonzero frame rate and codec-supported bitrate first.
    // Hardware CBR and maximum-frame-size controls are approximate. Reserve 5%
    // rather than making WebRTC discard already encoded reference pictures when
    // the hardware lands slightly above its nominal budget.
    let encoder_bitrate = bitrate_bps.saturating_sub(bitrate_bps.div_ceil(20)).max(1);
    let frame_bits = (encoder_bitrate / u64::from(framerate)).clamp(1, u64::from(u32::MAX)) as u32;
    Tunings {
        rate_control: RateControl::ConstantBitrate(encoder_bitrate),
        framerate,
        rc_buffer_size: Some(frame_bits),
        max_frame_size: Some(frame_bits),
        ..Tunings::default()
    }
}

/// Give VA-API a bounded leaky-bucket VBV window and per-frame ceiling while
/// keeping 5% headroom for driver and bitstream overhead.
pub(super) fn realtime_vbv_tunings(
    bitrate_bps: u64,
    framerate: u32,
    vbv_ms: u32,
    max_frame_mult: u32,
) -> Tunings {
    let encoder_bitrate = bitrate_bps.saturating_sub(bitrate_bps.div_ceil(20)).max(1);
    let frame_bits = (encoder_bitrate / u64::from(framerate)).clamp(1, u64::from(u32::MAX)) as u32;
    let vbv_bits = ((u128::from(encoder_bitrate) * u128::from(vbv_ms)) / 1_000)
        .max(u128::from(frame_bits).saturating_mul(2))
        .clamp(1, u128::from(u32::MAX)) as u32;
    let max_frame_bits = u64::from(frame_bits)
        .saturating_mul(u64::from(max_frame_mult))
        .min(u64::from(vbv_bits))
        .clamp(1, u64::from(u32::MAX)) as u32;
    Tunings {
        rate_control: RateControl::ConstantBitrate(encoder_bitrate),
        framerate,
        rc_buffer_size: Some(vbv_bits),
        max_frame_size: Some(max_frame_bits),
        ..Tunings::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bandwidth_reductions_shrink_the_bit_budget_without_reducing_fps_or_limiting_qp() {
        for fps in [1, 15, 30, 60, 144, 240] {
            let high = realtime_tunings(50_000_000, fps);
            let low = realtime_tunings(25_000_000, fps);
            assert_eq!(high.framerate, fps);
            assert_eq!(low.framerate, fps);
            assert_eq!(high.rate_control, RateControl::ConstantBitrate(47_500_000));
            assert_eq!(low.rate_control, RateControl::ConstantBitrate(23_750_000));
            assert_eq!(high.rc_buffer_size, Some(47_500_000 / fps));
            assert_eq!(low.rc_buffer_size, Some(23_750_000 / fps));
            assert_eq!(high.max_frame_size, high.rc_buffer_size);
            assert_eq!(low.max_frame_size, low.rc_buffer_size);
            assert_eq!(high.max_quality, u32::MAX);
            assert_eq!(low.max_quality, u32::MAX);
        }
    }

    #[test]
    fn vbv_tunings_scale_buffer_and_frame_ceiling_across_rates_and_framerates() {
        for bitrate_bps in [1_000_000_u64, 10_000_000, 30_000_000, 50_000_000] {
            let expected_cbr = bitrate_bps - bitrate_bps.div_ceil(20);
            for fps in [1_u32, 15, 30, 60, 120, 144, 240] {
                let tunings = realtime_vbv_tunings(bitrate_bps, fps, 250, 6);
                let frame_bits = (expected_cbr / u64::from(fps)) as u32;
                let expected_vbv = ((u128::from(expected_cbr) * 250) / 1_000)
                    .max(u128::from(frame_bits) * 2) as u32;
                let expected_max_frame =
                    (u64::from(frame_bits) * 6).min(u64::from(expected_vbv)) as u32;

                assert_eq!(
                    tunings.rate_control,
                    RateControl::ConstantBitrate(expected_cbr)
                );
                assert_eq!(tunings.framerate, fps);
                assert_eq!(tunings.rc_buffer_size, Some(expected_vbv));
                assert_eq!(tunings.max_frame_size, Some(expected_max_frame));
                assert!(expected_vbv >= frame_bits.saturating_mul(2));
                assert!(expected_max_frame <= expected_vbv);
                assert_eq!(tunings.max_quality, u32::MAX);
            }
        }
    }

    #[test]
    fn vbv_tunings_clamp_extreme_bitrates_without_overflow() {
        let tiny = realtime_vbv_tunings(1, 240, 250, 6);
        assert_eq!(tiny.rate_control, RateControl::ConstantBitrate(1));
        assert_eq!(tiny.rc_buffer_size, Some(2));
        assert_eq!(tiny.max_frame_size, Some(2));

        let huge = realtime_vbv_tunings(u64::MAX, 1, 250, 6);
        assert_eq!(huge.rc_buffer_size, Some(u32::MAX));
        assert_eq!(huge.max_frame_size, Some(u32::MAX));
        assert_eq!(huge.framerate, 1);

        // At 1 fps and 15 fps, 6x frame budget exceeds 250 ms VBV so max_frame_size caps at VBV.
        let low_fps = realtime_vbv_tunings(30_000_000, 15, 250, 6);
        assert_eq!(low_fps.max_frame_size, low_fps.rc_buffer_size);
        // At 60 fps, 6x frame budget (100 ms) is strictly below the 250 ms VBV window.
        let high_fps = realtime_vbv_tunings(30_000_000, 60, 250, 6);
        assert!(high_fps.max_frame_size < high_fps.rc_buffer_size);
    }
}

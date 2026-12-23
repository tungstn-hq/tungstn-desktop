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
}

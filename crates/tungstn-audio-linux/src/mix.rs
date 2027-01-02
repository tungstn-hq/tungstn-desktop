//! Pure-Rust 8-channel ITU-R BS.775 downmix, C¹ soft-knee ceiling limiter, and 1-LSB TPDF dither.

use std::f32::consts::FRAC_1_SQRT_2;

/// Number of channels negotiated on the Linux `SystemOutput` capture stream
/// (`[FL, FR, FC, LFE, RL, RR, SL, SR]`).
pub(crate) const SYSTEM_CAPTURE_CHANNELS: usize = 8;

/// Soft-knee limiter onset threshold (`-1 dBFS` = `10^(-1/20)`).
pub(crate) const LIMITER_THRESHOLD: f32 = 0.89125;

/// Dynamic surround fold-down gain selected from the currently linked surround slot pairs.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum SurroundDownmixMode {
    /// Quad or 5.1 layout using either `RL/RR` or `SL/SR` (`-3 dB` = `1/sqrt(2)`).
    #[default]
    SingleSurroundPair,
    /// 7.1 layout with both `RL/RR` and `SL/SR` active (`0.5` each).
    BothRearAndSide,
}

impl SurroundDownmixMode {
    #[inline]
    pub(crate) const fn surround_gain(self) -> f32 {
        match self {
            Self::SingleSurroundPair => FRAC_1_SQRT_2,
            Self::BothRearAndSide => 0.5,
        }
    }
}

/// Replace `NaN` and `±inf` with exact `0.0`.
#[inline]
pub(crate) fn sanitize_f32(sample: f32) -> f32 {
    if sample.is_finite() { sample } else { 0.0 }
}

/// C¹-continuous soft-knee ceiling limiter at `-1 dBFS` (`0.89125`).
///
/// - For `|x| <= T`: 100% unity transparent (`x`), preserving exact `0.0 -> 0.0`.
/// - For `|x| > T`: `sign(x) * (T + (1 - T) * tanh((|x| - T) / (1 - T)))`, asymptotically
///   approaching `±1.0` with continuous value and unit slope at `|x| = T`.
#[inline]
pub(crate) fn soft_limit(sample: f32) -> f32 {
    let x = sanitize_f32(sample);
    let abs_x = x.abs();
    if abs_x == 0.0 {
        return 0.0;
    }
    if abs_x <= LIMITER_THRESHOLD {
        return x;
    }
    let headroom = 1.0 - LIMITER_THRESHOLD;
    let compressed = LIMITER_THRESHOLD + headroom * ((abs_x - LIMITER_THRESHOLD) / headroom).tanh();
    compressed.copysign(x)
}

/// Deterministic xorshift64 generator producing 1-LSB triangular PDF (TPDF) dither while
/// preserving exact digital silence (`0.0 -> 0`).
#[derive(Clone, Debug)]
pub(crate) struct TpdfDither {
    state: u64,
}

impl Default for TpdfDither {
    fn default() -> Self {
        Self::new()
    }
}

impl TpdfDither {
    const INITIAL_SEED: u64 = 0x9E37_79B9_7F4A_7C15;

    pub(crate) const fn new() -> Self {
        Self {
            state: Self::INITIAL_SEED,
        }
    }

    #[inline]
    fn next_u32(&mut self) -> u32 {
        let mut x = self.state;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.state = x;
        (x >> 32) as u32
    }

    /// Returns a triangular-distributed dither value in `(-1.0, 1.0)` LSB.
    #[inline]
    fn next_tpdf_lsb(&mut self) -> f32 {
        const SCALE: f32 = 1.0 / ((1_u32 << 24) as f32);
        let u1 = ((self.next_u32() >> 8) as f32) * SCALE;
        let u2 = ((self.next_u32() >> 8) as f32) * SCALE;
        u1 - u2
    }

    /// Sanitize `NaN`/`±inf`, clamp to `[-1.0, 1.0]`, preserve exact digital silence (`0.0 -> 0`),
    /// and quantize to `i16` with 1-LSB TPDF dither.
    #[inline]
    pub(crate) fn quantize_f32_to_i16(&mut self, sample: f32) -> i16 {
        if !sample.is_finite() || sample == 0.0 {
            return 0;
        }
        let clamped = sample.clamp(-1.0, 1.0);
        let dither = self.next_tpdf_lsb();
        let scaled = (clamped * 32_767.0 + dither)
            .round()
            .clamp(f32::from(i16::MIN), f32::from(i16::MAX));
        scaled as i16
    }
}

/// Downmix one 8-channel `[FL, FR, FC, LFE, RL, RR, SL, SR]` frame into soft-limited stereo `f32`.
#[inline]
pub(crate) fn downmix_8ch_frame_to_stereo_f32(
    frame: [f32; SYSTEM_CAPTURE_CHANNELS],
    mode: SurroundDownmixMode,
) -> (f32, f32) {
    let fl = sanitize_f32(frame[0]);
    let fr = sanitize_f32(frame[1]);
    let fc = sanitize_f32(frame[2]);
    // frame[3] is LFE, intentionally omitted per ITU-R BS.775.
    let rl = sanitize_f32(frame[4]);
    let rr = sanitize_f32(frame[5]);
    let sl = sanitize_f32(frame[6]);
    let sr = sanitize_f32(frame[7]);

    let center = FRAC_1_SQRT_2 * fc;
    let surround_gain = mode.surround_gain();
    let left = soft_limit(fl + center + surround_gain * (rl + sl));
    let right = soft_limit(fr + center + surround_gain * (rr + sr));
    (left, right)
}

/// Downmix interleaved 8-channel `f32` PCM (`[FL, FR, FC, LFE, RL, RR, SL, SR]`) into interleaved
/// stereo `i16` PCM, replacing the contents of `out`.
#[cfg(test)]
pub(crate) fn downmix_8ch_f32_to_stereo_i16(
    input: &[f32],
    mode: SurroundDownmixMode,
    dither: &mut TpdfDither,
    out: &mut Vec<i16>,
) -> Result<(), usize> {
    if !input.len().is_multiple_of(SYSTEM_CAPTURE_CHANNELS) {
        return Err(input.len());
    }
    let frames = input.len() / SYSTEM_CAPTURE_CHANNELS;
    out.clear();
    out.reserve(frames.saturating_mul(2));
    for chunk in input.as_chunks::<SYSTEM_CAPTURE_CHANNELS>().0 {
        let frame = [
            chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
        ];
        let (left, right) = downmix_8ch_frame_to_stereo_f32(frame, mode);
        out.push(dither.quantize_f32_to_i16(left));
        out.push(dither.quantize_f32_to_i16(right));
    }
    Ok(())
}

/// Downmix little-endian 8-channel `F32LE` PCM bytes directly into interleaved stereo `i16` PCM,
/// replacing the contents of `out`.
pub(crate) fn downmix_8ch_bytes_to_stereo_i16(
    bytes: &[u8],
    mode: SurroundDownmixMode,
    dither: &mut TpdfDither,
    out: &mut Vec<i16>,
) -> Result<(), usize> {
    const FRAME_BYTES: usize = SYSTEM_CAPTURE_CHANNELS * size_of::<f32>();
    if !bytes.len().is_multiple_of(FRAME_BYTES) {
        return Err(bytes.len());
    }
    let frames = bytes.len() / FRAME_BYTES;
    out.clear();
    out.reserve(frames.saturating_mul(2));
    for chunk in bytes.as_chunks::<FRAME_BYTES>().0 {
        let read_f32 = |slot: usize| -> f32 {
            let base = slot * 4;
            f32::from_le_bytes([
                chunk[base],
                chunk[base + 1],
                chunk[base + 2],
                chunk[base + 3],
            ])
        };
        let frame = [
            read_f32(0),
            read_f32(1),
            read_f32(2),
            read_f32(3),
            read_f32(4),
            read_f32(5),
            read_f32(6),
            read_f32(7),
        ];
        let (left, right) = downmix_8ch_frame_to_stereo_f32(frame, mode);
        out.push(dither.quantize_f32_to_i16(left));
        out.push(dither.quantize_f32_to_i16(right));
    }
    Ok(())
}

/// Convert interleaved stereo `f32` PCM (`[FL, FR]`) into interleaved stereo `i16` PCM with
/// 1-LSB TPDF dither, replacing the contents of `out`.
#[cfg(test)]
pub(crate) fn convert_stereo_f32_to_i16(
    input: &[f32],
    dither: &mut TpdfDither,
    out: &mut Vec<i16>,
) -> Result<(), usize> {
    if !input.len().is_multiple_of(2) {
        return Err(input.len());
    }
    out.clear();
    out.reserve(input.len());
    for &sample in input {
        out.push(dither.quantize_f32_to_i16(sample));
    }
    Ok(())
}

/// Convert little-endian stereo `F32LE` PCM bytes directly into interleaved stereo `i16` PCM,
/// replacing the contents of `out`.
pub(crate) fn convert_stereo_f32_bytes_to_i16(
    bytes: &[u8],
    dither: &mut TpdfDither,
    out: &mut Vec<i16>,
) -> Result<(), usize> {
    const FRAME_BYTES: usize = 2 * size_of::<f32>();
    if !bytes.len().is_multiple_of(FRAME_BYTES) {
        return Err(bytes.len());
    }
    out.clear();
    out.reserve(bytes.len() / size_of::<f32>());
    for sample_bytes in bytes.as_chunks::<{ size_of::<f32>() }>().0 {
        let sample = f32::from_le_bytes([
            sample_bytes[0],
            sample_bytes[1],
            sample_bytes[2],
            sample_bytes[3],
        ]);
        out.push(dither.quantize_f32_to_i16(sample));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::f32::consts::FRAC_1_SQRT_2;

    use super::{
        LIMITER_THRESHOLD, SurroundDownmixMode, TpdfDither, convert_stereo_f32_bytes_to_i16,
        convert_stereo_f32_to_i16, downmix_8ch_bytes_to_stereo_i16, downmix_8ch_f32_to_stereo_i16,
        downmix_8ch_frame_to_stereo_f32, soft_limit,
    };

    #[test]
    fn exact_silence_is_preserved_bit_for_bit() {
        let mut dither = TpdfDither::new();
        let mut out = Vec::new();
        let zeros = [0.0_f32; 8 * 16];
        downmix_8ch_f32_to_stereo_i16(
            &zeros,
            SurroundDownmixMode::SingleSurroundPair,
            &mut dither,
            &mut out,
        )
        .expect("aligned 8ch zeros");
        assert_eq!(out.len(), 32);
        assert!(out.iter().all(|&s| s == 0));

        let stereo_zeros = [0.0_f32, -0.0_f32, 0.0_f32, 0.0_f32];
        convert_stereo_f32_to_i16(&stereo_zeros, &mut dither, &mut out)
            .expect("aligned stereo zeros");
        assert_eq!(out, vec![0, 0, 0, 0]);
    }

    #[test]
    fn soft_limiter_is_unity_transparent_below_threshold_and_smooth_above() {
        assert_eq!(soft_limit(0.0), 0.0);
        assert_eq!(soft_limit(-0.0), 0.0);
        assert_eq!(soft_limit(0.5), 0.5);
        assert_eq!(soft_limit(-0.5), -0.5);
        assert_eq!(soft_limit(LIMITER_THRESHOLD), LIMITER_THRESHOLD);
        assert_eq!(soft_limit(-LIMITER_THRESHOLD), -LIMITER_THRESHOLD);

        // Continuity and finite slope across knee.
        let eps = 1e-4_f32;
        let just_above = soft_limit(LIMITER_THRESHOLD + eps);
        let slope = (just_above - LIMITER_THRESHOLD) / eps;
        assert!(
            (slope - 1.0).abs() < 1e-3,
            "C1 knee slope must be ~1.0, got {slope}"
        );

        // Monotonic and bounded below 1.0 for strong overloads (e.g. summed multi-app peaks).
        let loud_a = soft_limit(1.5);
        let loud_b = soft_limit(3.0);
        assert!(loud_a > LIMITER_THRESHOLD && loud_a < 1.0);
        assert!(loud_b > loud_a && loud_b <= 1.0);
        assert_eq!(soft_limit(-3.0), -loud_b);
        assert_eq!(soft_limit(f32::NAN), 0.0);
        assert_eq!(soft_limit(f32::INFINITY), 0.0);
        assert_eq!(soft_limit(f32::NEG_INFINITY), 0.0);
    }

    #[test]
    fn itu_downmix_weights_center_omits_lfe_and_scales_5_1_vs_7_1_surrounds() {
        // Stereo unity.
        let (l, r) = downmix_8ch_frame_to_stereo_f32(
            [0.25, -0.5, 0.0, 0.9, 0.0, 0.0, 0.0, 0.0],
            SurroundDownmixMode::SingleSurroundPair,
        );
        assert!((l - 0.25).abs() < 1e-6);
        assert!((r - (-0.5)).abs() < 1e-6);

        // Center (or mono) folds at -3 dB (1/sqrt(2)) equally into L and R.
        let (l, r) = downmix_8ch_frame_to_stereo_f32(
            [0.0, 0.0, 0.5, 1.0, 0.0, 0.0, 0.0, 0.0],
            SurroundDownmixMode::SingleSurroundPair,
        );
        let expected_c = 0.5 * FRAC_1_SQRT_2;
        assert!((l - expected_c).abs() < 1e-6);
        assert!((r - expected_c).abs() < 1e-6);

        // 5.1 (RL/RR): surround gain = 1/sqrt(2).
        let (l, r) = downmix_8ch_frame_to_stereo_f32(
            [0.0, 0.0, 0.0, 0.0, 0.4, -0.2, 0.0, 0.0],
            SurroundDownmixMode::SingleSurroundPair,
        );
        assert!((l - 0.4 * FRAC_1_SQRT_2).abs() < 1e-6);
        assert!((r - (-0.2) * FRAC_1_SQRT_2).abs() < 1e-6);

        // 5.1 (SL/SR): surround gain = 1/sqrt(2).
        let (l, r) = downmix_8ch_frame_to_stereo_f32(
            [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.4, -0.2],
            SurroundDownmixMode::SingleSurroundPair,
        );
        assert!((l - 0.4 * FRAC_1_SQRT_2).abs() < 1e-6);
        assert!((r - (-0.2) * FRAC_1_SQRT_2).abs() < 1e-6);

        // 7.1 (RL/RR + SL/SR): surround gain = 0.5 each.
        let (l, r) = downmix_8ch_frame_to_stereo_f32(
            [0.0, 0.0, 0.0, 0.0, 0.4, -0.2, 0.2, -0.4],
            SurroundDownmixMode::BothRearAndSide,
        );
        assert!((l - 0.3).abs() < 1e-6);
        assert!((r - (-0.3)).abs() < 1e-6);
    }

    #[test]
    fn sanitizes_nan_and_inf_and_matches_byte_decoders() {
        let frame = [
            f32::NAN,
            f32::INFINITY,
            0.2,
            f32::NEG_INFINITY,
            0.0,
            0.0,
            0.0,
            0.0,
        ];
        let bytes: Vec<u8> = frame.iter().flat_map(|s| s.to_le_bytes()).collect();
        let mut d1 = TpdfDither::new();
        let mut d2 = TpdfDither::new();
        let mut out_f32 = Vec::new();
        let mut out_bytes = Vec::new();

        downmix_8ch_f32_to_stereo_i16(
            &frame,
            SurroundDownmixMode::SingleSurroundPair,
            &mut d1,
            &mut out_f32,
        )
        .expect("f32 downmix");
        downmix_8ch_bytes_to_stereo_i16(
            &bytes,
            SurroundDownmixMode::SingleSurroundPair,
            &mut d2,
            &mut out_bytes,
        )
        .expect("bytes downmix");
        assert_eq!(out_f32, out_bytes);
        assert!(out_f32[0] > 4000 && out_f32[1] > 4000);

        // Misaligned byte slices fail cleanly.
        assert_eq!(
            downmix_8ch_bytes_to_stereo_i16(
                &[0_u8; 12],
                SurroundDownmixMode::SingleSurroundPair,
                &mut d1,
                &mut out_f32
            ),
            Err(12)
        );
        assert_eq!(
            convert_stereo_f32_bytes_to_i16(&[0_u8; 6], &mut d1, &mut out_f32),
            Err(6)
        );
    }
}

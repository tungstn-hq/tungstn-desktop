//! Reconciled NVENC preset, tuning, CBR headroom, VBV, and zero-IDR dynamic rate math.

use tungstn_media::{VideoResolution, codec::EncoderConfig};

use crate::{error::NvencError, ffi::sys};

/// Pixel threshold above which primary preset steps down from P4 to P3 (1440p).
const QHD_PIXELS: u64 = 2560 * 1440;
/// Pixel threshold (~90.4% of 4K, covering maximized 4K windows down to 3840×1954) at which
/// high-framerate (`>= 50 fps`) streams switch directly to ULL single-pass P1.
const NEAR_UHD_PIXELS: u64 = 7_500_000;
/// Pixel threshold above which streams switch directly to ULL single-pass P1 at any framerate (4K).
const UHD_PIXELS: u64 = 3840 * 2160;
/// Pixel-rate threshold in pixels × millihertz (400 MP/s) at which streams switch directly to ULL
/// single-pass P1 (covering 1440p120, ultrawide 3440×1440@120, 5120×1440@60, etc.).
const ULL_PIXEL_RATE_MILLIHERTZ: u128 = 400_000_000_000;
/// Frame-rate threshold in millihertz above which near-4K/4K streams switch to ULL single-pass P1 (covers 4K50/59.94/60+).
const HIGH_FPS_UHD_MHZ: u32 = 50_000;
/// Frame-rate threshold in millihertz for 60 fps.
const SIXTY_FPS_MHZ: u32 = 60_000;
/// VBV window duration in milliseconds for strict real-time streaming CBR.
const VBV_WINDOW_MS: u128 = 150;

/// Preset, tuning info, multi-pass, and AQ combination for an NVENC session attempt.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct PresetSelection {
    pub preset_guid: sys::Guid,
    pub preset_name: &'static str,
    pub tuning_info: u32,
    pub multi_pass: u32,
    pub enable_spatial_aq: bool,
}

/// Ordered initialization attempts (primary, optional fallback).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct PresetPlan {
    pub primary: PresetSelection,
    pub fallback: Option<PresetSelection>,
}

/// Selects the primary and fallback preset/tuning/multi-pass plan for a resolution and FPS.
///
/// - Below the ULL threshold (`<= 1440p60`, `1080p120`, `3440×1440@60`, `3840×1600@60`, `4K30`,
///   and maximized near-4K windows at `30 fps`): Primary is `LOW_LATENCY` +
///   `TWO_PASS_QUARTER_RESOLUTION` + `P4` (`P3` when `w * h > 2560 * 1440 || fps_mhz > 60_000`)
///   with Spatial AQ enabled. Fallback on `UNSUPPORTED_PARAM`/`INVALID_PARAM` is
///   `ULTRA_LOW_LATENCY` + `MULTI_PASS_DISABLED` with the same preset.
/// - `> 4K` at any framerate, `>= 7.5M pixels` at `>= 50 fps` (covering full `4K50/59.94/60/120`
///   and maximized 4K windows such as `3840×2088@50/60`), or `>= 400 MP/s` pixel rate (covering
///   `1440p120`, `3440×1440@120`, `5120×1440@60`): Directly uses `ULTRA_LOW_LATENCY` +
///   `MULTI_PASS_DISABLED` + `P1` with Spatial AQ disabled so single-NVENC laptop GPUs sustain
///   high pixel rates without SM contention against concurrent D3D11/Vulkan conversion or
///   compositor work.
pub(crate) fn select_preset_plan(resolution: VideoResolution, fps_millihertz: u32) -> PresetPlan {
    let pixels = u64::from(resolution.width()) * u64::from(resolution.height());
    let pixel_rate_mhz = u128::from(pixels) * u128::from(fps_millihertz);
    let needs_single_pass_ull = pixels > UHD_PIXELS
        || (pixels >= NEAR_UHD_PIXELS && fps_millihertz >= HIGH_FPS_UHD_MHZ)
        || pixel_rate_mhz >= ULL_PIXEL_RATE_MILLIHERTZ;
    if needs_single_pass_ull {
        return PresetPlan {
            primary: PresetSelection {
                preset_guid: sys::NV_ENC_PRESET_P1_GUID,
                preset_name: "P1",
                tuning_info: sys::NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY,
                multi_pass: sys::NV_ENC_MULTI_PASS_DISABLED,
                enable_spatial_aq: false,
            },
            fallback: None,
        };
    }

    let (preset_guid, preset_name) = if pixels > QHD_PIXELS || fps_millihertz > SIXTY_FPS_MHZ {
        (sys::NV_ENC_PRESET_P3_GUID, "P3")
    } else {
        (sys::NV_ENC_PRESET_P4_GUID, "P4")
    };

    let primary = PresetSelection {
        preset_guid,
        preset_name,
        tuning_info: sys::NV_ENC_TUNING_INFO_LOW_LATENCY,
        multi_pass: sys::NV_ENC_TWO_PASS_QUARTER_RESOLUTION,
        enable_spatial_aq: true,
    };
    let fallback = PresetSelection {
        preset_guid,
        preset_name,
        tuning_info: sys::NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY,
        multi_pass: sys::NV_ENC_MULTI_PASS_DISABLED,
        enable_spatial_aq: true,
    };
    PresetPlan {
        primary,
        fallback: Some(fallback),
    }
}

/// Computed CBR rate-control register values for NVENC initialization or dynamic reconfiguration.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct RateControlValues {
    /// Bitrate after reserving 5% streaming headroom.
    pub encoder_bps: u64,
    /// `averageBitRate` programmed into `NV_ENC_RC_PARAMS` (scaled for fixed session FPS).
    pub average_bitrate: u32,
    /// `maxBitRate` programmed into `NV_ENC_RC_PARAMS` (kept equal to `average_bitrate`).
    pub max_bitrate: u32,
    /// `vbvBufferSize` in bits (150 ms of real `encoder_bps`, at least 2 real frames).
    pub vbv_buffer_size: u32,
    /// `vbvInitialDelay` in bits (90% of `vbv_buffer_size`).
    pub vbv_initial_delay: u32,
}

/// Computes NVENC CBR rate-control values for a target bitrate and active cadence while keeping
/// the session's initialized `frameRateNum / frameRateDen` constant (zero-IDR reconfiguration).
pub(crate) fn compute_rate_control(
    bitrate_bps: u64,
    active_fps_millihertz: u32,
    initial_fps_millihertz: u32,
) -> Result<RateControlValues, NvencError> {
    if !EncoderConfig::valid_rate(bitrate_bps, active_fps_millihertz)
        || !EncoderConfig::valid_rate(bitrate_bps, initial_fps_millihertz)
    {
        return Err(NvencError::InvalidConfig(format!(
            "invalid bitrate ({bitrate_bps} bps) or fps ({active_fps_millihertz} mHz / init {initial_fps_millihertz} mHz)"
        )));
    }

    // Reserve 5% transport/framing headroom so real CBR never crowds the congestion target.
    let encoder_bps = bitrate_bps.saturating_sub(bitrate_bps.div_ceil(20)).max(1);

    // Keep frameRateNum/frameRateDen fixed so SPS VUI timing never changes mid-stream.
    // Scale averageBitRate so bits-per-frame matches active_fps_millihertz:
    //   bits_per_frame = average_bitrate / initial_fps = encoder_bps / active_fps.
    let scaled_bps = (u128::from(encoder_bps) * u128::from(initial_fps_millihertz))
        / u128::from(active_fps_millihertz);
    let average_bitrate = scaled_bps.clamp(1, u128::from(u32::MAX)) as u32;

    // 150 ms VBV window derived from real encoder_bps, with a 2-real-frame floor.
    let real_frame_bits =
        ((u128::from(encoder_bps) * 1000) / u128::from(active_fps_millihertz)).max(1);
    let vbv_150ms_bits = (u128::from(encoder_bps) * VBV_WINDOW_MS) / 1000;
    let vbv_buffer_size = vbv_150ms_bits
        .max(real_frame_bits.saturating_mul(2))
        .clamp(1, u128::from(u32::MAX)) as u32;
    let vbv_initial_delay = ((u64::from(vbv_buffer_size) * 9) / 10).max(1) as u32;

    Ok(RateControlValues {
        encoder_bps,
        average_bitrate,
        max_bitrate: average_bitrate,
        vbv_buffer_size,
        vbv_initial_delay,
    })
}

/// Converts a millihertz cadence (e.g. `60_000` or `59_940`) into a reduced `(num, den)` fraction.
pub(crate) const fn fps_fraction(fps_millihertz: u32) -> (u32, u32) {
    let g = gcd(fps_millihertz, 1000);
    (fps_millihertz / g, 1000 / g)
}

const fn gcd(mut a: u32, mut b: u32) -> u32 {
    while b != 0 {
        let r = a % b;
        a = b;
        b = r;
    }
    if a == 0 { 1 } else { a }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preset_selection_matches_resolution_and_framerate_tiers() {
        let qhd = VideoResolution::new(2560, 1440).expect("1440p");
        let uhd = VideoResolution::new(3840, 2160).expect("4k");
        let big = VideoResolution::new(5120, 2880).expect("5k");

        let p_1440p60 = select_preset_plan(qhd, 60_000);
        assert_eq!(p_1440p60.primary.preset_name, "P4");
        assert_eq!(
            p_1440p60.primary.tuning_info,
            sys::NV_ENC_TUNING_INFO_LOW_LATENCY
        );
        assert_eq!(
            p_1440p60.primary.multi_pass,
            sys::NV_ENC_TWO_PASS_QUARTER_RESOLUTION
        );
        let fb = p_1440p60.fallback.expect("fallback");
        assert_eq!(fb.preset_name, "P4");
        assert_eq!(fb.tuning_info, sys::NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY);
        assert_eq!(fb.multi_pass, sys::NV_ENC_MULTI_PASS_DISABLED);

        let p_1440p120 = select_preset_plan(qhd, 120_000);
        // 2560 * 1440 * 120 = 442.4 MP/s >= 400 MP/s -> P1/ULL/single-pass/AQ=false.
        assert_eq!(p_1440p120.primary.preset_name, "P1");
        assert_eq!(
            p_1440p120.primary.tuning_info,
            sys::NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY
        );
        assert_eq!(
            p_1440p120.primary.multi_pass,
            sys::NV_ENC_MULTI_PASS_DISABLED
        );
        assert!(!p_1440p120.primary.enable_spatial_aq);
        assert!(p_1440p120.fallback.is_none());

        let p_4k30 = select_preset_plan(uhd, 30_000);
        assert_eq!(p_4k30.primary.preset_name, "P3");
        assert_eq!(
            p_4k30.primary.tuning_info,
            sys::NV_ENC_TUNING_INFO_LOW_LATENCY
        );
        assert_eq!(
            p_4k30.primary.multi_pass,
            sys::NV_ENC_TWO_PASS_QUARTER_RESOLUTION
        );
        assert!(p_4k30.primary.enable_spatial_aq);

        let p_4k60 = select_preset_plan(uhd, 60_000);
        assert_eq!(p_4k60.primary.preset_name, "P1");
        assert_eq!(
            p_4k60.primary.tuning_info,
            sys::NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY
        );
        assert_eq!(p_4k60.primary.multi_pass, sys::NV_ENC_MULTI_PASS_DISABLED);
        assert!(!p_4k60.primary.enable_spatial_aq);
        assert!(p_4k60.fallback.is_none());

        let p_4k5994 = select_preset_plan(uhd, 59_940);
        assert_eq!(p_4k5994.primary.preset_name, "P1");
        assert_eq!(p_4k5994.primary.multi_pass, sys::NV_ENC_MULTI_PASS_DISABLED);
        assert!(!p_4k5994.primary.enable_spatial_aq);

        let p_4k120 = select_preset_plan(uhd, 120_000);
        assert_eq!(p_4k120.primary.preset_name, "P1");
        assert_eq!(
            p_4k120.primary.tuning_info,
            sys::NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY
        );
        assert_eq!(p_4k120.primary.multi_pass, sys::NV_ENC_MULTI_PASS_DISABLED);
        assert!(!p_4k120.primary.enable_spatial_aq);
        assert!(p_4k120.fallback.is_none());

        let p_5k60 = select_preset_plan(big, 60_000);
        assert_eq!(p_5k60.primary.preset_name, "P1");
        assert!(!p_5k60.primary.enable_spatial_aq);
        assert!(p_5k60.fallback.is_none());
    }

    #[test]
    fn preset_selection_covers_maximized_4k_windows_and_400mp_pixel_rate_boundary() {
        for (w, h, fps_mhz, label) in [
            (3840, 2088, 60_000, "3840x2088@60"),
            (3840, 2088, 50_000, "3840x2088@50"),
            (3840, 2064, 50_000, "3840x2064@50"),
            (3440, 1440, 120_000, "3440x1440@120"),
            (5120, 1440, 60_000, "5120x1440@60"),
            (2560, 1440, 120_000, "1440p120"),
            (3840, 2160, 50_000, "4K50"),
            (3840, 2160, 59_940, "4K59.94"),
            (3840, 2160, 60_000, "4K60"),
            (3840, 2160, 120_000, "4K120"),
            (5120, 2880, 60_000, "5K60"),
        ] {
            let res = VideoResolution::new(w, h).expect(label);
            let plan = select_preset_plan(res, fps_mhz);
            assert_eq!(plan.primary.preset_name, "P1", "{label} preset");
            assert_eq!(
                plan.primary.tuning_info,
                sys::NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY,
                "{label} tuning"
            );
            assert_eq!(
                plan.primary.multi_pass,
                sys::NV_ENC_MULTI_PASS_DISABLED,
                "{label} multi_pass"
            );
            assert!(!plan.primary.enable_spatial_aq, "{label} spatial_aq");
            assert!(plan.fallback.is_none(), "{label} fallback");
        }

        for (w, h, fps_mhz, expected_preset, label) in [
            (1920, 1080, 60_000, "P4", "1080p60"),
            (2560, 1440, 60_000, "P4", "1440p60"),
            (1920, 1080, 120_000, "P3", "1080p120"),
            (3840, 2160, 30_000, "P3", "4K30"),
            (3840, 2088, 30_000, "P3", "3840x2088@30"),
            (3440, 1440, 60_000, "P3", "3440x1440@60"),
            (3840, 1600, 60_000, "P3", "3840x1600@60"),
        ] {
            let res = VideoResolution::new(w, h).expect(label);
            let plan = select_preset_plan(res, fps_mhz);
            assert_eq!(plan.primary.preset_name, expected_preset, "{label} preset");
            assert_eq!(
                plan.primary.tuning_info,
                sys::NV_ENC_TUNING_INFO_LOW_LATENCY,
                "{label} tuning"
            );
            assert_eq!(
                plan.primary.multi_pass,
                sys::NV_ENC_TWO_PASS_QUARTER_RESOLUTION,
                "{label} multi_pass"
            );
            assert!(plan.primary.enable_spatial_aq, "{label} spatial_aq");
            let fb = plan.fallback.expect("two-pass fallback");
            assert_eq!(fb.preset_name, expected_preset, "{label} fallback preset");
            assert_eq!(
                fb.tuning_info,
                sys::NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY,
                "{label} fallback tuning"
            );
            assert_eq!(
                fb.multi_pass,
                sys::NV_ENC_MULTI_PASS_DISABLED,
                "{label} fallback multi_pass"
            );
        }
    }

    #[test]
    fn cbr_headroom_vbv_and_scaled_reconfigure_math_are_exact() {
        // 20 Mbps at 60 fps -> 5% headroom = 19_000_000 bps.
        // 150 ms VBV = 2_850_000 bits (> 2 * 316_666 = 633_332).
        // Initial delay = 90% = 2_565_000 bits.
        let init = compute_rate_control(20_000_000, 60_000, 60_000).expect("valid");
        assert_eq!(init.encoder_bps, 19_000_000);
        assert_eq!(init.average_bitrate, 19_000_000);
        assert_eq!(init.max_bitrate, 19_000_000);
        assert_eq!(init.vbv_buffer_size, 2_850_000);
        assert_eq!(init.vbv_initial_delay, 2_565_000);

        // Drop to 1 Mbps @ 30 fps while session stays configured at 60 fps:
        // encoder_bps = 950_000; scaled averageBitRate = 950_000 * 60 / 30 = 1_900_000.
        // real_frame_bits = 950_000 / 30 = 31_666; 2 frames = 63_332; 150ms = 142_500.
        let half_fps = compute_rate_control(1_000_000, 30_000, 60_000).expect("valid");
        assert_eq!(half_fps.encoder_bps, 950_000);
        assert_eq!(half_fps.average_bitrate, 1_900_000);
        assert_eq!(half_fps.vbv_buffer_size, 142_500);
        assert_eq!(half_fps.vbv_initial_delay, 128_250);

        // Low FPS (5 fps) where 2 real frames (400 ms) exceeds 150 ms VBV floor:
        // encoder_bps = 950_000; real_frame_bits = 190_000; 2 frames = 380_000 > 142_500.
        let low_fps = compute_rate_control(1_000_000, 5_000, 60_000).expect("valid");
        assert_eq!(low_fps.vbv_buffer_size, 380_000);
        assert_eq!(low_fps.vbv_initial_delay, 342_000);

        assert!(compute_rate_control(0, 60_000, 60_000).is_err());
        assert!(compute_rate_control(1_000_000, 0, 60_000).is_err());
    }

    #[test]
    fn fps_fractions_reduce_cleanly() {
        assert_eq!(fps_fraction(60_000), (60, 1));
        assert_eq!(fps_fraction(59_940), (2997, 50));
        assert_eq!(fps_fraction(30_000), (30, 1));
        assert_eq!(fps_fraction(144_000), (144, 1));
    }
}

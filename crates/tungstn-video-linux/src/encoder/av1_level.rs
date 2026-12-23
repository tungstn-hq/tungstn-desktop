#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Av1SequenceLevel {
    pub(super) index: u8,
    pub(super) tier: u8,
}

#[derive(Clone, Copy)]
struct LevelLimit {
    index: u8,
    max_picture_size: u64,
    max_width: u32,
    max_height: u32,
    max_display_rate: u64,
    main_bitrate_bps: u64,
    high_bitrate_bps: Option<u64>,
}

// Defined AV1 levels from Annex A. Missing indices such as 2.2 and 4.2 are
// reserved rather than usable intermediate levels.
const LEVEL_LIMITS: &[LevelLimit] = &[
    level(0, 147_456, 2_048, 1_152, 4_423_680, 1_500_000, None),
    level(1, 278_784, 2_816, 1_584, 8_363_520, 3_000_000, None),
    level(4, 665_856, 4_352, 2_448, 19_975_680, 6_000_000, None),
    level(5, 1_065_024, 5_504, 3_096, 31_950_720, 10_000_000, None),
    level(
        8,
        2_359_296,
        6_144,
        3_456,
        70_778_880,
        12_000_000,
        Some(30_000_000),
    ),
    level(
        9,
        2_359_296,
        6_144,
        3_456,
        141_557_760,
        20_000_000,
        Some(50_000_000),
    ),
    level(
        12,
        8_912_896,
        8_192,
        4_352,
        267_386_880,
        30_000_000,
        Some(100_000_000),
    ),
    level(
        13,
        8_912_896,
        8_192,
        4_352,
        534_773_760,
        40_000_000,
        Some(160_000_000),
    ),
    level(
        14,
        8_912_896,
        8_192,
        4_352,
        1_069_547_520,
        60_000_000,
        Some(240_000_000),
    ),
    level(
        16,
        35_651_584,
        16_384,
        8_704,
        1_069_547_520,
        60_000_000,
        Some(240_000_000),
    ),
    level(
        17,
        35_651_584,
        16_384,
        8_704,
        2_139_095_040,
        100_000_000,
        Some(480_000_000),
    ),
    level(
        18,
        35_651_584,
        16_384,
        8_704,
        4_278_190_080,
        160_000_000,
        Some(800_000_000),
    ),
];

const fn level(
    index: u8,
    max_picture_size: u64,
    max_width: u32,
    max_height: u32,
    max_display_rate: u64,
    main_bitrate_bps: u64,
    high_bitrate_bps: Option<u64>,
) -> LevelLimit {
    LevelLimit {
        index,
        max_picture_size,
        max_width,
        max_height,
        max_display_rate,
        main_bitrate_bps,
        high_bitrate_bps,
    }
}

pub(super) fn select_sequence_level(
    width: u32,
    height: u32,
    framerate: u32,
    bitrate_bps: u64,
) -> Option<Av1SequenceLevel> {
    let picture_size = u64::from(width) * u64::from(height);
    let display_rate = u128::from(picture_size) * u128::from(framerate);

    LEVEL_LIMITS.iter().find_map(|limit| {
        let dimensions_fit = picture_size <= limit.max_picture_size
            && width <= limit.max_width
            && height <= limit.max_height;
        if !dimensions_fit || display_rate > u128::from(limit.max_display_rate) {
            return None;
        }
        if bitrate_bps <= limit.main_bitrate_bps {
            return Some(Av1SequenceLevel {
                index: limit.index,
                tier: 0,
            });
        }
        (bitrate_bps <= limit.high_bitrate_bps?).then_some(Av1SequenceLevel {
            index: limit.index,
            tier: 1,
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selects_minimum_conformant_realtime_level_and_tier() {
        assert_eq!(select_sequence_level(426, 240, 30, 1_500_000), level_2_0());
        assert_eq!(
            select_sequence_level(1_920, 1_080, 30, 12_000_000),
            level_4_0()
        );
        assert_eq!(
            select_sequence_level(1_920, 1_080, 60, 20_000_000),
            level_4_1()
        );
        assert_eq!(
            select_sequence_level(3_840, 2_160, 30, 30_000_000),
            level_5_0()
        );
        assert_eq!(
            select_sequence_level(3_840, 2_160, 60, 40_000_000),
            level_5_1()
        );
        assert_eq!(
            select_sequence_level(3_840, 2_160, 60, 50_000_000),
            Some(Av1SequenceLevel { index: 13, tier: 1 }),
        );
    }

    #[test]
    fn rejects_parameters_outside_defined_levels() {
        assert_eq!(select_sequence_level(16_384, 16_384, 60, 50_000_000), None);
    }

    const fn level_2_0() -> Option<Av1SequenceLevel> {
        Some(Av1SequenceLevel { index: 0, tier: 0 })
    }

    const fn level_4_0() -> Option<Av1SequenceLevel> {
        Some(Av1SequenceLevel { index: 8, tier: 0 })
    }

    const fn level_4_1() -> Option<Av1SequenceLevel> {
        Some(Av1SequenceLevel { index: 9, tier: 0 })
    }

    const fn level_5_0() -> Option<Av1SequenceLevel> {
        Some(Av1SequenceLevel { index: 12, tier: 0 })
    }

    const fn level_5_1() -> Option<Av1SequenceLevel> {
        Some(Av1SequenceLevel { index: 13, tier: 0 })
    }
}

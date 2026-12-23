use serde_json::json;
use tungstn_core::{emoji_cache::EmojiCacheStats, emoticons::EmojiRepairRunResult};

#[test]
fn cache_stats_response_preserves_exact_type_and_serialization() {
    for (stats, expected) in [
        (
            EmojiCacheStats {
                cached_count: 0,
                total_size_bytes: 0,
            },
            json!({ "cached_count": 0, "total_size_bytes": 0 }),
        ),
        (
            EmojiCacheStats {
                cached_count: u32::MAX,
                total_size_bytes: u64::MAX,
            },
            json!({
                "cached_count": 4_294_967_295_u64,
                "total_size_bytes": 18_446_744_073_709_551_615_u64
            }),
        ),
    ] {
        assert_eq!(
            serde_json::to_value(stats).expect("cache stats should serialize"),
            expected
        );
    }
}

#[test]
fn eager_cache_count_preserves_u32_serialization() {
    for (count, expected) in [
        (0_u32, json!(0)),
        (1_u32, json!(1)),
        (u32::MAX, json!(4_294_967_295_u64)),
    ] {
        assert_eq!(
            serde_json::to_value(count).expect("cache count should serialize"),
            expected
        );
    }
}

#[test]
fn repair_result_preserves_exact_type_and_serialization() {
    for (result, expected) in [
        (
            EmojiRepairRunResult::default(),
            json!({
                "claimed_count": 0,
                "published_count": 0,
                "failed_count": 0,
                "skipped_count": 0
            }),
        ),
        (
            EmojiRepairRunResult {
                claimed_count: 1,
                published_count: 2,
                failed_count: 3,
                skipped_count: u32::MAX,
            },
            json!({
                "claimed_count": 1,
                "published_count": 2,
                "failed_count": 3,
                "skipped_count": 4_294_967_295_u64
            }),
        ),
    ] {
        assert_eq!(
            serde_json::to_value(result).expect("repair result should serialize"),
            expected
        );
    }
}

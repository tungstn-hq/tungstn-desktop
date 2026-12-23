//! SDK vector-diff mirror characterization contracts.

use std::sync::Arc;

use matrix_sdk_ui::{
    eyeball_im::{Vector, VectorDiff},
    timeline::TimelineItem,
};

use super::{super::SdkTimelineMirror, support::SdkTimelineFixture};

fn item_ids(items: &Vector<Arc<TimelineItem>>) -> Vec<String> {
    items
        .iter()
        .map(|item| item.unique_id().0.clone())
        .collect()
}

fn expected_item_ids(items: &[&Arc<TimelineItem>]) -> Vec<String> {
    items
        .iter()
        .map(|item| item.unique_id().0.clone())
        .collect()
}

fn assert_item_order(mirror: &SdkTimelineMirror, expected: &[&Arc<TimelineItem>]) {
    assert_eq!(
        item_ids(mirror.observed_items()),
        expected_item_ids(expected)
    );
}

fn vector(items: &[&Arc<TimelineItem>]) -> Vector<Arc<TimelineItem>> {
    items.iter().map(|item| Arc::clone(item)).collect()
}

#[tokio::test]
async fn every_vector_diff_variant_preserves_mirror_order() {
    let fixture = SdkTimelineFixture::new().await;
    let a = fixture.pending_text("mirror variant a").await;
    let b = fixture.pending_text("mirror variant b").await;
    let c = fixture.pending_text("mirror variant c").await;
    let d = fixture.pending_text("mirror variant d").await;
    let e = fixture.pending_text("mirror variant e").await;
    let f = fixture.pending_text("mirror variant f").await;
    let mut mirror = SdkTimelineMirror::new(vector(&[&a, &b, &c]));

    mirror.apply_batch(vec![VectorDiff::Append {
        values: vector(&[&d, &e]),
    }]);
    assert_item_order(&mirror, &[&a, &b, &c, &d, &e]);

    mirror.apply_batch(vec![VectorDiff::Clear]);
    assert_item_order(&mirror, &[]);

    mirror.apply_batch(vec![VectorDiff::PushFront {
        value: Arc::clone(&c),
    }]);
    assert_item_order(&mirror, &[&c]);

    mirror.apply_batch(vec![VectorDiff::PushBack {
        value: Arc::clone(&d),
    }]);
    assert_item_order(&mirror, &[&c, &d]);

    mirror.apply_batch(vec![VectorDiff::PopFront]);
    assert_item_order(&mirror, &[&d]);

    mirror.apply_batch(vec![VectorDiff::Insert {
        index: 0,
        value: Arc::clone(&b),
    }]);
    assert_item_order(&mirror, &[&b, &d]);

    mirror.apply_batch(vec![VectorDiff::Set {
        index: 1,
        value: Arc::clone(&c),
    }]);
    assert_item_order(&mirror, &[&b, &c]);

    mirror.apply_batch(vec![VectorDiff::PushBack {
        value: Arc::clone(&d),
    }]);
    mirror.apply_batch(vec![VectorDiff::Remove { index: 1 }]);
    assert_item_order(&mirror, &[&b, &d]);

    mirror.apply_batch(vec![VectorDiff::PushFront {
        value: Arc::clone(&a),
    }]);
    mirror.apply_batch(vec![VectorDiff::Truncate { length: 2 }]);
    assert_item_order(&mirror, &[&a, &b]);

    mirror.apply_batch(vec![VectorDiff::PopBack]);
    assert_item_order(&mirror, &[&a]);

    mirror.apply_batch(vec![VectorDiff::Reset {
        values: vector(&[&e, &f]),
    }]);
    assert_item_order(&mirror, &[&e, &f]);
}

#[tokio::test]
async fn diff_batches_apply_fifo_and_reset_recovers_the_full_snapshot() {
    let fixture = SdkTimelineFixture::new().await;
    let a = fixture.pending_text("mirror batch a").await;
    let b = fixture.pending_text("mirror batch b").await;
    let c = fixture.pending_text("mirror batch c").await;
    let d = fixture.pending_text("mirror batch d").await;
    let e = fixture.pending_text("mirror batch e").await;
    let f = fixture.pending_text("mirror batch f").await;
    let g = fixture.pending_text("mirror batch g").await;
    let h = fixture.pending_text("mirror batch h").await;
    let mut mirror = SdkTimelineMirror::new(vector(&[&a, &b]));
    let batch = vec![
        VectorDiff::PushBack {
            value: Arc::clone(&c),
        },
        VectorDiff::Insert {
            index: 1,
            value: Arc::clone(&d),
        },
        VectorDiff::Set {
            index: 0,
            value: Arc::clone(&e),
        },
        VectorDiff::Remove { index: 2 },
    ];

    mirror.apply_batch(batch);
    assert_item_order(&mirror, &[&e, &d, &c]);

    mirror.apply_batch(vec![
        VectorDiff::Reset {
            values: vector(&[&f, &g]),
        },
        VectorDiff::PushBack {
            value: Arc::clone(&h),
        },
    ]);
    assert_item_order(&mirror, &[&f, &g, &h]);
}

#[tokio::test]
async fn out_of_range_set_and_remove_are_no_ops() {
    let fixture = SdkTimelineFixture::new().await;
    let a = fixture.pending_text("mirror bounds a").await;
    let b = fixture.pending_text("mirror bounds b").await;
    let replacement = fixture.pending_text("mirror bounds replacement").await;
    let mut mirror = SdkTimelineMirror::new(vector(&[&a, &b]));
    let out_of_range_index = mirror.observed_items().len();

    mirror.apply_batch(vec![VectorDiff::Set {
        index: out_of_range_index,
        value: replacement,
    }]);
    assert_item_order(&mirror, &[&a, &b]);

    mirror.apply_batch(vec![VectorDiff::Remove { index: usize::MAX }]);
    assert_item_order(&mirror, &[&a, &b]);
}

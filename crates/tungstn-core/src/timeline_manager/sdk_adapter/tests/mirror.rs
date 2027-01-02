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

#[tokio::test]
async fn search_events_builds_original_and_edit_versions_without_wire_raw_json() {
    use matrix_sdk::ruma::{event_id, events::room::message::RoomMessageEventContent, user_id};
    use matrix_sdk_test::event_factory::EventFactory;

    use crate::search::{SearchIndexService, SearchScope};

    let fixture = SdkTimelineFixture::new().await;
    let sender = user_id!("@alice:example.org");
    let original_id = event_id!("$mirror-original:example.org");
    let edit_id = event_id!("$mirror-edit:example.org");

    let _ = fixture
        .sync_event(
            EventFactory::new()
                .text_msg("original search body")
                .sender(sender)
                .event_id(original_id)
                .server_ts(1_720_000_000_000),
            original_id,
        )
        .await;
    let edited_item = fixture
        .sync_event(
            EventFactory::new()
                .text_msg("* edited search body")
                .edit(
                    original_id,
                    RoomMessageEventContent::text_plain("edited search body").into(),
                )
                .sender(sender)
                .event_id(edit_id)
                .server_ts(1_720_000_005_000),
            original_id,
        )
        .await;

    let converted = fixture.convert_event(&edited_item);
    assert!(converted.data.is_edited);
    let wire = serde_json::to_value(&converted.data).expect("wire JSON serializes");
    assert!(wire.get("raw_json").is_none());

    let mirror = SdkTimelineMirror::new(vector(&[&edited_item]));
    let search_rows = mirror.search_events(vec![converted.data]);
    assert_eq!(search_rows.len(), 1);
    let raw = search_rows[0]
        .raw_json
        .as_ref()
        .expect("mirror search row synthesizes raw_json from SDK item");
    assert_eq!(raw["content"]["body"], "original search body");
    assert_eq!(
        raw["unsigned"]["m.relations"]["m.replace"]["event_id"],
        edit_id.as_str()
    );

    let db_path = std::env::temp_dir().join(format!(
        "tungstn-mirror-search-versions-{}.sqlite3",
        uuid::Uuid::new_v4()
    ));
    let search = SearchIndexService::open(db_path).expect("search index opens");
    search
        .apply_search_rows("client", "!room:example.org", &search_rows)
        .await
        .expect("apply search rows");

    let edited_hits = search
        .search(
            "client".to_owned(),
            "search body".to_owned(),
            SearchScope::Room {
                room_id: "!room:example.org".to_owned(),
            },
            10,
        )
        .await
        .expect("search edited body");
    assert_eq!(edited_hits.results.len(), 1);
    assert_eq!(edited_hits.results[0].event_id, original_id.as_str());
    assert_eq!(edited_hits.results[0].body_preview, "edited search body");

    search
        .redact_event("client", "!room:example.org", edit_id.as_str())
        .await
        .expect("redact edit restores original version");
    let restored_hits = search
        .search(
            "client".to_owned(),
            "search body".to_owned(),
            SearchScope::Room {
                room_id: "!room:example.org".to_owned(),
            },
            10,
        )
        .await
        .expect("search restored original body");
    assert_eq!(restored_hits.results.len(), 1);
    assert_eq!(restored_hits.results[0].event_id, original_id.as_str());
    assert_eq!(
        restored_hits.results[0].body_preview,
        "original search body"
    );
}

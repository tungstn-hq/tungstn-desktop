use std::path::{Path, PathBuf};

use serde_json::{Value, json};
use tungstn_core::config::PreferenceStore;
use tungstn_ipc_types::PreferenceValue;
use uuid::Uuid;

use super::{GET_PREFERENCE, SET_PREFERENCE, dispatch};

struct UniqueTempRoot {
    path: PathBuf,
}

impl UniqueTempRoot {
    fn new(name: &str) -> Self {
        Self {
            path: std::env::temp_dir().join(format!(
                "tungstn-preference-routing-{name}-{}",
                Uuid::new_v4()
            )),
        }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for UniqueTempRoot {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn assert_integral_change(
    changes: &mut tokio::sync::broadcast::Receiver<tungstn_core::config::PreferenceChanged>,
    expected_key: &str,
) {
    let change = changes
        .try_recv()
        .expect("setting a preference should publish a change");
    assert_eq!(change.key, expected_key);
    assert_eq!(change.value, PreferenceValue::Float(42.0));
}

#[test]
fn dispatch_preserves_inert_open_events_round_trip_and_persistence() {
    const KEY: &str = "routing.persisted-integral";

    let root = UniqueTempRoot::new("persistence");
    let preferences_path = root.path().join("nested/preferences.json");
    assert!(!root.path().exists());

    let preferences =
        PreferenceStore::open(&preferences_path).expect("open an empty preference store");
    assert!(
        !root.path().exists(),
        "opening an empty preference store must not create its root"
    );

    let mut changes = preferences.subscribe();
    for _ in 0..2 {
        let response = dispatch(
            preferences.as_ref(),
            SET_PREFERENCE,
            json!({ "key": KEY, "value": 42 }),
        )
        .expect("set an integral preference");
        assert_eq!(response, Value::Null);
        assert_integral_change(&mut changes, KEY);
    }
    assert!(matches!(
        changes.try_recv(),
        Err(tokio::sync::broadcast::error::TryRecvError::Empty)
    ));

    let round_trip = dispatch(preferences.as_ref(), GET_PREFERENCE, json!({ "key": KEY }))
        .expect("get the stored preference");
    assert_eq!(round_trip, json!(42.0));

    drop(changes);
    drop(preferences);

    let reopened =
        PreferenceStore::open(&preferences_path).expect("reopen the persisted preference store");
    let persisted = dispatch(reopened.as_ref(), GET_PREFERENCE, json!({ "key": KEY }))
        .expect("get the persisted preference");
    assert_eq!(persisted, json!(42.0));
}

#[test]
fn dispatch_keeps_best_effort_persistence_failures_non_fatal() {
    const KEY: &str = "routing.best-effort";
    const VALUE: &str = "in-memory";

    let root = UniqueTempRoot::new("persistence-failure");
    std::fs::create_dir_all(root.path()).expect("create the test root");
    let blocked_parent = root.path().join("not-a-directory");
    std::fs::write(
        &blocked_parent,
        b"file blocks preference directory creation",
    )
    .expect("create the blocking file");
    let preferences_path = blocked_parent.join("preferences.json");

    let preferences =
        PreferenceStore::open(&preferences_path).expect("open an empty preference store");
    let mut changes = preferences.subscribe();

    let response = dispatch(
        preferences.as_ref(),
        SET_PREFERENCE,
        json!({ "key": KEY, "value": VALUE }),
    )
    .expect("persistence failure should remain best effort");
    assert_eq!(response, Value::Null);

    let stored = dispatch(preferences.as_ref(), GET_PREFERENCE, json!({ "key": KEY }))
        .expect("get the in-memory preference after persistence fails");
    assert_eq!(stored, json!(VALUE));

    let change = changes
        .try_recv()
        .expect("failed persistence should still publish a change");
    assert_eq!(change.key, KEY);
    assert_eq!(change.value, PreferenceValue::String(VALUE.to_owned()));
    assert!(matches!(
        changes.try_recv(),
        Err(tokio::sync::broadcast::error::TryRecvError::Empty)
    ));
    assert!(
        blocked_parent.is_file(),
        "the persistence path must remain blocked by a file"
    );
}

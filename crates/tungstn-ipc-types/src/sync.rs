//! Shared sync-status wire contracts.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct ClientSyncStatus {
    pub client_id: String,
    pub lifecycle: SyncLifecycle,
    pub room_list: RoomListStatus,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub enum SyncLifecycle {
    NotStarted,
    SettingUp,
    Recovering,
    Running,
    Offline,
    Error,
    Terminated,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "kind")]
pub enum RoomListStatus {
    Unknown,
    NotLoaded,
    Loaded {
        maximum_number_of_rooms: Option<u32>,
        visible_entry_count: Option<u32>,
    },
}

#[cfg(test)]
mod tests {
    use serde::{Serialize, de::DeserializeOwned};
    use serde_json::{Value, json};

    use super::{ClientSyncStatus, RoomListStatus, SyncLifecycle};

    fn assert_round_trip<T>(wire: Value)
    where
        T: Serialize + DeserializeOwned,
    {
        let decoded = serde_json::from_value::<T>(wire.clone())
            .expect("deserialize sync-status wire contract");
        assert_eq!(
            serde_json::to_value(decoded).expect("serialize sync-status wire contract"),
            wire
        );
    }

    #[test]
    fn sync_lifecycle_preserves_every_external_tag() {
        for (status, wire) in [
            (SyncLifecycle::NotStarted, json!("NotStarted")),
            (SyncLifecycle::SettingUp, json!("SettingUp")),
            (SyncLifecycle::Recovering, json!("Recovering")),
            (SyncLifecycle::Running, json!("Running")),
            (SyncLifecycle::Offline, json!("Offline")),
            (SyncLifecycle::Error, json!("Error")),
            (SyncLifecycle::Terminated, json!("Terminated")),
        ] {
            assert_eq!(
                serde_json::to_value(status).expect("serialize sync lifecycle"),
                wire
            );
            assert_eq!(
                serde_json::from_value::<SyncLifecycle>(wire).expect("deserialize sync lifecycle"),
                status
            );
        }
    }

    #[test]
    fn room_list_status_preserves_tagged_variants_and_nullability() {
        for wire in [
            json!({ "kind": "Unknown" }),
            json!({ "kind": "NotLoaded" }),
            json!({
                "kind": "Loaded",
                "maximum_number_of_rooms": 12,
                "visible_entry_count": 4,
            }),
            json!({
                "kind": "Loaded",
                "maximum_number_of_rooms": null,
                "visible_entry_count": 4,
            }),
            json!({
                "kind": "Loaded",
                "maximum_number_of_rooms": 12,
                "visible_entry_count": null,
            }),
            json!({
                "kind": "Loaded",
                "maximum_number_of_rooms": null,
                "visible_entry_count": null,
            }),
        ] {
            assert_round_trip::<RoomListStatus>(wire);
        }
    }

    #[test]
    fn room_list_counts_preserve_u32_boundaries() {
        let valid = json!({
            "kind": "Loaded",
            "maximum_number_of_rooms": u32::MAX,
            "visible_entry_count": u32::MAX,
        });
        assert_round_trip::<RoomListStatus>(valid.clone());

        for (field, invalid_value) in [
            ("maximum_number_of_rooms", json!(-1)),
            ("maximum_number_of_rooms", json!(4_294_967_296_u64)),
            ("visible_entry_count", json!(-1)),
            ("visible_entry_count", json!(4_294_967_296_u64)),
        ] {
            let mut invalid = valid.clone();
            invalid[field] = invalid_value;
            let error = serde_json::from_value::<RoomListStatus>(invalid)
                .expect_err("room-list count must remain an optional u32");
            assert!(error.is_data(), "{field} must reject values outside u32");
        }
    }

    #[test]
    fn client_sync_status_preserves_exact_shape_and_round_trips() {
        assert_round_trip::<ClientSyncStatus>(json!({
            "client_id": "client-a",
            "lifecycle": "Error",
            "room_list": {
                "kind": "Loaded",
                "maximum_number_of_rooms": 12,
                "visible_entry_count": 4,
            },
            "last_error": "sync failed",
        }));

        assert_round_trip::<ClientSyncStatus>(json!({
            "client_id": "client-b",
            "lifecycle": "NotStarted",
            "room_list": { "kind": "Unknown" },
            "last_error": null,
        }));
    }
}

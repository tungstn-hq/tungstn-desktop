use tungstn_core::{
    models::enums::PushRule,
    notifications::{
        GlobalNotificationState, RoomNotificationModeSetting, RoomNotificationSettingsState,
        RoomNotificationState, SpaceNotificationMode, SpaceNotificationState,
        SpaceNotificationSummary, SpaceNotificationUpdateResult,
    },
};
use tungstn_ipc_types as ipc;

#[test]
fn notification_wire_type_public_paths_are_exact_compatibility_aliases() {
    macro_rules! assert_identical_type {
        ($core:ty, $canonical:ty) => {{
            let canonical: Option<$canonical> = None::<$core>;
            let compatibility: Option<$core> = canonical;
            assert!(compatibility.is_none());
        }};
    }

    assert_identical_type!(PushRule, ipc::PushRule);
    assert_identical_type!(GlobalNotificationState, ipc::GlobalNotificationState);
    assert_identical_type!(
        RoomNotificationModeSetting,
        ipc::RoomNotificationModeSetting
    );
    assert_identical_type!(
        RoomNotificationSettingsState,
        ipc::RoomNotificationSettingsState
    );
    assert_identical_type!(RoomNotificationState, ipc::RoomNotificationState);
    assert_identical_type!(SpaceNotificationMode, ipc::SpaceNotificationMode);
    assert_identical_type!(SpaceNotificationState, ipc::SpaceNotificationState);
    assert_identical_type!(SpaceNotificationSummary, ipc::SpaceNotificationSummary);
    assert_identical_type!(
        SpaceNotificationUpdateResult,
        ipc::SpaceNotificationUpdateResult
    );
}

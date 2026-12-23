use tungstn_core::sync::{
    ClientSyncStatus as CoreClientSyncStatus, RoomListStatus as CoreRoomListStatus,
    SyncLifecycle as CoreSyncLifecycle,
};
use tungstn_ipc_types::{
    ClientSyncStatus as IpcClientSyncStatus, RoomListStatus as IpcRoomListStatus,
    SyncLifecycle as IpcSyncLifecycle,
};

macro_rules! assert_identical_type {
    ($core:ty, $ipc:ty) => {{
        let canonical: Option<$ipc> = None::<$core>;
        let compatibility: Option<$core> = canonical;
        assert!(compatibility.is_none());
    }};
}

#[test]
fn sync_wire_types_remain_identical_at_the_core_compatibility_paths() {
    assert_identical_type!(CoreClientSyncStatus, IpcClientSyncStatus);
    assert_identical_type!(CoreSyncLifecycle, IpcSyncLifecycle);
    assert_identical_type!(CoreRoomListStatus, IpcRoomListStatus);
}

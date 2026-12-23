use tungstn_core::models::enums::{RoomType as CoreRoomType, RoomVisibility as CoreRoomVisibility};
use tungstn_ipc_types::{RoomType as IpcRoomType, RoomVisibility as IpcRoomVisibility};

macro_rules! assert_identical_type {
    ($core:ty, $ipc:ty) => {{
        let canonical: Option<$ipc> = None::<$core>;
        let compatibility: Option<$core> = canonical;
        assert!(compatibility.is_none());
    }};
}

#[test]
fn room_wire_types_remain_identical_at_the_core_compatibility_paths() {
    assert_identical_type!(CoreRoomType, IpcRoomType);
    assert_identical_type!(CoreRoomVisibility, IpcRoomVisibility);
}

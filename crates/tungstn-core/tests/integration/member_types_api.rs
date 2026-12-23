use tungstn_core::models::member::{
    MemberInfo as CoreMemberInfo, MemberPresence as CoreMemberPresence,
    MemberRole as CoreMemberRole,
};
use tungstn_ipc_types::{
    MemberInfo as IpcMemberInfo, MemberPresence as IpcMemberPresence, MemberRole as IpcMemberRole,
};

macro_rules! assert_identical_type {
    ($core:ty, $ipc:ty) => {{
        let canonical: Option<$ipc> = None::<$core>;
        let compatibility: Option<$core> = canonical;
        assert!(compatibility.is_none());
    }};
}

#[test]
fn member_wire_types_remain_identical_at_the_core_compatibility_paths() {
    assert_identical_type!(CoreMemberInfo, IpcMemberInfo);
    assert_identical_type!(CoreMemberPresence, IpcMemberPresence);
    assert_identical_type!(CoreMemberRole, IpcMemberRole);
}

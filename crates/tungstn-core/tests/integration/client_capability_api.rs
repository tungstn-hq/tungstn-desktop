use tungstn_core::client::{
    AuthenticatedClient, HomeserverCapabilitiesHandle, IgnoredUserEntry, IgnoredUsersState,
    InvalidRoomId, MediaFetchError, MediaHandle, MyProfile, ProfileFieldSupport, ProfileHandle,
    RoomVersionCapabilityEntry, RoomVersionStability, RoomVersionsCapability, SpaceDirectoryHandle,
    UserProfile,
};
use tungstn_core::verification::VerificationHandle;

fn assert_clone_send_sync<T: Clone + Send + Sync>() {}

#[test]
fn client_capability_types_are_public_cloneable_handles() {
    assert_clone_send_sync::<AuthenticatedClient>();
    assert_clone_send_sync::<ProfileHandle>();
    assert_clone_send_sync::<HomeserverCapabilitiesHandle>();
    assert_clone_send_sync::<MediaHandle>();
    assert_clone_send_sync::<SpaceDirectoryHandle>();
    assert_clone_send_sync::<VerificationHandle>();

    fn assert_public_dto<T>() {}
    assert_public_dto::<MyProfile>();
    assert_public_dto::<UserProfile>();
    assert_public_dto::<ProfileFieldSupport>();
    assert_public_dto::<RoomVersionCapabilityEntry>();
    assert_public_dto::<RoomVersionStability>();
    assert_public_dto::<RoomVersionsCapability>();
    assert_public_dto::<IgnoredUserEntry>();
    assert_public_dto::<IgnoredUsersState>();
    assert_public_dto::<InvalidRoomId>();
    assert_public_dto::<MediaFetchError>();
}

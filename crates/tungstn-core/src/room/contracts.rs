use matrix_sdk::ruma::api::client::room::Visibility;
use matrix_sdk::ruma::events::room::{
    guest_access::GuestAccess, history_visibility::HistoryVisibility, join_rules::JoinRule,
};

pub use tungstn_ipc_types::{
    CreateRoomRequest, KnockRequestSummary, PowerLevelTag, PowerLevelTagIcon, PowerLevelTagInput,
    PowerLevelTagSource, RoomAccessPreview, RoomAccessSettingsState, RoomAttachmentUpload,
    RoomBridgeReference, RoomBridgeState, RoomBridgeStateEvent, RoomDirectoryVisibility,
    RoomGuestAccess, RoomHistoryVisibility, RoomJoinRule, RoomKnockRequests, RoomMembership,
    RoomModerationMember, RoomModerationState, RoomPollHistoryAnswer, RoomPollHistoryEntry,
    RoomPollHistoryState, RoomPowerLevelDefaults, RoomPowerLevelDefaultsPatch, RoomPowerLevelEvent,
    RoomPowerLevelState, RoomPowerLevelTags, RoomPowerLevelUser, RoomSummary, RoomUpgradeRelation,
    RoomUploadedAttachment,
};

pub(crate) fn room_upgrade_relation_from_matrix(
    room: &matrix_sdk::room::Room,
) -> RoomUpgradeRelation {
    let successor = room.successor_room();
    RoomUpgradeRelation {
        predecessor_room_id: room
            .predecessor_room()
            .map(|predecessor| predecessor.room_id.to_string()),
        successor_room_id: successor
            .as_ref()
            .map(|successor| successor.room_id.to_string()),
        successor_reason: successor.and_then(|successor| successor.reason),
    }
}

pub(crate) fn room_join_rule_from_matrix(rule: Option<JoinRule>) -> RoomJoinRule {
    match rule {
        Some(JoinRule::Public) => RoomJoinRule::Public,
        Some(JoinRule::Invite) => RoomJoinRule::Invite,
        Some(JoinRule::Knock) => RoomJoinRule::Knock,
        Some(JoinRule::Private) => RoomJoinRule::Private,
        Some(JoinRule::Restricted(_)) => RoomJoinRule::Restricted,
        Some(JoinRule::KnockRestricted(_)) => RoomJoinRule::KnockRestricted,
        Some(JoinRule::_Custom(_)) => RoomJoinRule::Custom,
        Some(_) => RoomJoinRule::Custom,
        None => RoomJoinRule::Invite,
    }
}

pub(crate) fn room_join_rule_to_matrix(rule: RoomJoinRule) -> Option<JoinRule> {
    match rule {
        RoomJoinRule::Public => Some(JoinRule::Public),
        RoomJoinRule::Invite => Some(JoinRule::Invite),
        RoomJoinRule::Knock => Some(JoinRule::Knock),
        RoomJoinRule::Private => Some(JoinRule::Private),
        RoomJoinRule::Restricted
        | RoomJoinRule::KnockRestricted
        | RoomJoinRule::Custom
        | RoomJoinRule::Unknown => None,
    }
}

pub(crate) fn room_history_visibility_from_matrix(
    visibility: HistoryVisibility,
) -> RoomHistoryVisibility {
    match visibility {
        HistoryVisibility::WorldReadable => RoomHistoryVisibility::WorldReadable,
        HistoryVisibility::Shared => RoomHistoryVisibility::Shared,
        HistoryVisibility::Invited => RoomHistoryVisibility::Invited,
        HistoryVisibility::Joined => RoomHistoryVisibility::Joined,
        HistoryVisibility::_Custom(_) => RoomHistoryVisibility::Custom,
        _ => RoomHistoryVisibility::Custom,
    }
}

pub(crate) fn room_history_visibility_to_matrix(
    visibility: RoomHistoryVisibility,
) -> Option<HistoryVisibility> {
    match visibility {
        RoomHistoryVisibility::WorldReadable => Some(HistoryVisibility::WorldReadable),
        RoomHistoryVisibility::Shared => Some(HistoryVisibility::Shared),
        RoomHistoryVisibility::Invited => Some(HistoryVisibility::Invited),
        RoomHistoryVisibility::Joined => Some(HistoryVisibility::Joined),
        RoomHistoryVisibility::Custom => None,
    }
}

pub(crate) fn room_guest_access_from_matrix(access: GuestAccess) -> RoomGuestAccess {
    match access {
        GuestAccess::CanJoin => RoomGuestAccess::CanJoin,
        GuestAccess::Forbidden => RoomGuestAccess::Forbidden,
        GuestAccess::_Custom(_) => RoomGuestAccess::Custom,
        _ => RoomGuestAccess::Custom,
    }
}

pub(crate) fn room_guest_access_as_matrix_str(access: RoomGuestAccess) -> Option<&'static str> {
    match access {
        RoomGuestAccess::CanJoin => Some("can_join"),
        RoomGuestAccess::Forbidden => Some("forbidden"),
        RoomGuestAccess::Custom => None,
    }
}

pub(crate) fn room_directory_visibility_from_matrix(
    visibility: Visibility,
) -> RoomDirectoryVisibility {
    match visibility {
        Visibility::Public => RoomDirectoryVisibility::Public,
        Visibility::Private => RoomDirectoryVisibility::Private,
        Visibility::_Custom(_) => RoomDirectoryVisibility::Unknown,
        _ => RoomDirectoryVisibility::Unknown,
    }
}

pub(crate) fn room_directory_visibility_to_matrix(
    visibility: RoomDirectoryVisibility,
) -> Option<Visibility> {
    match visibility {
        RoomDirectoryVisibility::Public => Some(Visibility::Public),
        RoomDirectoryVisibility::Private => Some(Visibility::Private),
        RoomDirectoryVisibility::Unsupported | RoomDirectoryVisibility::Unknown => None,
    }
}

pub(crate) fn room_directory_visibility_raw_value(
    visibility: RoomDirectoryVisibility,
) -> Option<&'static str> {
    match visibility {
        RoomDirectoryVisibility::Public => Some("public"),
        RoomDirectoryVisibility::Private => Some("private"),
        RoomDirectoryVisibility::Unsupported | RoomDirectoryVisibility::Unknown => None,
    }
}

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::api::client::room::Visibility;
    use matrix_sdk::ruma::events::room::{
        guest_access::GuestAccess, history_visibility::HistoryVisibility, join_rules::JoinRule,
    };

    use super::{
        RoomDirectoryVisibility, RoomGuestAccess, RoomHistoryVisibility, RoomJoinRule,
        room_directory_visibility_from_matrix, room_directory_visibility_raw_value,
        room_directory_visibility_to_matrix, room_guest_access_as_matrix_str,
        room_guest_access_from_matrix, room_history_visibility_from_matrix,
        room_history_visibility_to_matrix, room_join_rule_from_matrix, room_join_rule_to_matrix,
    };

    #[test]
    fn room_join_rule_maps_known_matrix_values() {
        assert_eq!(
            room_join_rule_from_matrix(Some(JoinRule::Public)),
            RoomJoinRule::Public
        );
        assert_eq!(
            room_join_rule_from_matrix(Some(JoinRule::Invite)),
            RoomJoinRule::Invite
        );
        assert_eq!(room_join_rule_from_matrix(None), RoomJoinRule::Invite);
    }

    #[test]
    fn room_join_rule_does_not_write_unsupported_values() {
        assert_eq!(
            room_join_rule_to_matrix(RoomJoinRule::Public),
            Some(JoinRule::Public)
        );
        assert_eq!(room_join_rule_to_matrix(RoomJoinRule::Restricted), None);
        assert_eq!(
            room_join_rule_to_matrix(RoomJoinRule::KnockRestricted),
            None
        );
        assert_eq!(room_join_rule_to_matrix(RoomJoinRule::Custom), None);
        assert_eq!(room_join_rule_to_matrix(RoomJoinRule::Unknown), None);
    }

    #[test]
    fn room_guest_access_does_not_write_custom_values() {
        assert_eq!(
            room_guest_access_from_matrix(GuestAccess::CanJoin),
            RoomGuestAccess::CanJoin
        );
        assert_eq!(
            room_guest_access_as_matrix_str(RoomGuestAccess::CanJoin),
            Some("can_join")
        );
        assert_eq!(
            room_guest_access_as_matrix_str(RoomGuestAccess::Custom),
            None
        );
    }

    #[test]
    fn room_history_visibility_does_not_write_custom_values() {
        assert_eq!(
            room_history_visibility_from_matrix(HistoryVisibility::Shared),
            RoomHistoryVisibility::Shared
        );
        assert_eq!(
            room_history_visibility_to_matrix(RoomHistoryVisibility::Shared),
            Some(HistoryVisibility::Shared)
        );
        assert_eq!(
            room_history_visibility_to_matrix(RoomHistoryVisibility::Custom),
            None
        );
    }

    #[test]
    fn directory_visibility_maps_matrix_public_private_values() {
        assert_eq!(
            room_directory_visibility_from_matrix(Visibility::Public),
            RoomDirectoryVisibility::Public
        );
        assert_eq!(
            room_directory_visibility_from_matrix(Visibility::Private),
            RoomDirectoryVisibility::Private
        );
        assert_eq!(
            room_directory_visibility_to_matrix(RoomDirectoryVisibility::Public),
            Some(Visibility::Public)
        );
        assert_eq!(
            room_directory_visibility_to_matrix(RoomDirectoryVisibility::Private),
            Some(Visibility::Private)
        );
        assert_eq!(
            room_directory_visibility_raw_value(RoomDirectoryVisibility::Public),
            Some("public")
        );
        assert_eq!(
            room_directory_visibility_raw_value(RoomDirectoryVisibility::Private),
            Some("private")
        );
    }

    #[test]
    fn directory_visibility_rejects_unknown_and_unsupported_for_writes() {
        assert_eq!(
            room_directory_visibility_to_matrix(RoomDirectoryVisibility::Unknown),
            None
        );
        assert_eq!(
            room_directory_visibility_to_matrix(RoomDirectoryVisibility::Unsupported),
            None
        );
        assert_eq!(
            room_directory_visibility_raw_value(RoomDirectoryVisibility::Unknown),
            None
        );
        assert_eq!(
            room_directory_visibility_raw_value(RoomDirectoryVisibility::Unsupported),
            None
        );
    }
}

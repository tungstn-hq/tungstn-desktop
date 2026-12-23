pub mod enums {
    //! Compatibility exports for shared enumerations crossing the FFI boundary.

    pub use tungstn_ipc_types::{LoginResult, PushRule, RoomType, RoomVisibility};
}
pub mod events {
    //! Timeline event models (re-exported from timeline module for organization).

    pub use crate::timeline::{
        EventContent, EventStatus, ReactionGroup, TimelineEventData, TimelineItemData,
    };
}
pub mod member {
    //! Compatibility exports for room member wire contracts.

    pub use tungstn_ipc_types::{MemberInfo, MemberPresence, MemberRole};
}
pub mod permissions {
    //! Role-based permissions model.

    pub use tungstn_ipc_types::Permissions;
}

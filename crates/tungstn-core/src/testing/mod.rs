#[cfg(any(test, feature = "loopback-test-fixtures"))]
pub mod loopback_fixture;

use crate::error::{CoreError, Result};
use crate::matrix_ops::{MatrixClientOps, MatrixRoomOps};
use crate::models::member::MemberInfo;
use crate::models::permissions::Permissions;

#[derive(Debug, Clone, Default)]
pub struct FakeMatrixClient {
    pub user_id: Option<String>,
    pub joined_room_ids: Vec<String>,
}

impl MatrixClientOps for FakeMatrixClient {
    fn user_id(&self) -> Option<String> {
        self.user_id.clone()
    }

    fn get_joined_room_ids(&self) -> Vec<String> {
        self.joined_room_ids.clone()
    }
}

#[derive(Debug, Clone)]
pub struct FakeRoom {
    pub room_id: String,
    pub own_user_id: String,
    pub members: std::result::Result<Vec<MemberInfo>, String>,
    pub permissions: Permissions,
}

impl FakeRoom {
    pub fn new(room_id: impl Into<String>, own_user_id: impl Into<String>) -> Self {
        Self {
            room_id: room_id.into(),
            own_user_id: own_user_id.into(),
            members: Ok(Vec::new()),
            permissions: Permissions::default(),
        }
    }

    pub fn with_members(mut self, members: Vec<MemberInfo>) -> Self {
        self.members = Ok(members);
        self
    }

    pub fn with_member_error(mut self, message: impl Into<String>) -> Self {
        self.members = Err(message.into());
        self
    }

    pub fn with_permissions(mut self, permissions: Permissions) -> Self {
        self.permissions = permissions;
        self
    }
}

impl MatrixRoomOps for FakeRoom {
    fn matrix_room_id(&self) -> String {
        self.room_id.clone()
    }

    fn matrix_own_user_id(&self) -> String {
        self.own_user_id.clone()
    }

    async fn active_members(&self) -> Result<Vec<MemberInfo>> {
        self.members.clone().map_err(CoreError::msg)
    }

    async fn permissions(&self) -> Permissions {
        self.permissions.clone()
    }
}

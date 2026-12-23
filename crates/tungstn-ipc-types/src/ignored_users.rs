use serde::{Deserialize, Serialize};

/// A Matrix user currently ignored by this account.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct IgnoredUserEntry {
    pub client_id: String,
    pub user_id: String,
    pub display_name: Option<String>,
    pub avatar_url: Option<String>,
}

/// Account-level ignored user list state for a single Matrix session.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct IgnoredUsersState {
    pub client_id: String,
    pub users: Vec<IgnoredUserEntry>,
}

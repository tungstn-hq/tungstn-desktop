use serde::Serialize;

#[derive(Debug, Clone, Serialize, schemars::JsonSchema)]
pub enum RoomVersionStability {
    Stable,
    Unstable,
    Unknown,
}

#[derive(Debug, Clone, Serialize, schemars::JsonSchema)]
pub struct RoomVersionCapabilityEntry {
    pub version: String,
    pub stability: RoomVersionStability,
}

#[derive(Debug, Clone, Serialize, schemars::JsonSchema)]
pub struct RoomVersionsCapability {
    pub default_version: String,
    pub available: Vec<RoomVersionCapabilityEntry>,
}

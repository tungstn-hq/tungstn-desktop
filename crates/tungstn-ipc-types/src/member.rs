//! Room member information exposed across the IPC boundary.

use serde::{Deserialize, Serialize};

use crate::room::RoomMembership;

/// Role of a room member, derived from their power level.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema, PartialEq, Eq)]
pub enum MemberRole {
    /// Power level ≥ 100.
    Administrator,
    /// Power level ≥ 50.
    Moderator,
    /// All other members.
    Member,
}

/// Presence state of a user.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema, PartialEq, Eq)]
pub enum MemberPresence {
    Online,
    Unavailable,
    Offline,
    /// Not yet known (server may not support presence, or no event received yet).
    Unknown,
}

fn default_member_membership() -> RoomMembership {
    RoomMembership::Joined
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct MemberInfo {
    pub user_id: String,
    pub display_name: Option<String>,
    pub avatar_url: Option<String>,
    pub role: MemberRole,
    pub presence: MemberPresence,
    pub power_level: Option<i64>,
    pub is_creator: bool,
    #[serde(default = "default_member_membership")]
    pub membership: RoomMembership,
}

#[cfg(test)]
mod wire_contract_tests {
    use serde::{Serialize, de::DeserializeOwned};
    use serde_json::{Value, json};

    use super::{MemberInfo, MemberPresence, MemberRole};
    use crate::room::RoomMembership;

    fn assert_round_trip<T>(wire: Value)
    where
        T: Serialize + DeserializeOwned,
    {
        let decoded: T = serde_json::from_value(wire.clone()).expect("wire value should decode");
        assert_eq!(
            serde_json::to_value(decoded).expect("wire value should encode"),
            wire
        );
    }

    #[test]
    fn member_roles_preserve_every_variant_spelling() {
        for wire in [json!("Administrator"), json!("Moderator"), json!("Member")] {
            assert_round_trip::<MemberRole>(wire);
        }
    }

    #[test]
    fn member_presence_preserves_every_variant_spelling() {
        for wire in [
            json!("Online"),
            json!("Unavailable"),
            json!("Offline"),
            json!("Unknown"),
        ] {
            assert_round_trip::<MemberPresence>(wire);
        }
    }

    #[test]
    fn member_info_round_trips_every_optional_profile_combination() {
        for wire in [
            json!({
                "user_id": "@creator:example.org",
                "display_name": "Creator",
                "avatar_url": "mxc://example.org/creator",
                "role": "Administrator",
                "presence": "Online",
                "power_level": null,
                "is_creator": true,
                "membership": "Joined"
            }),
            json!({
                "user_id": "@admin:example.org",
                "display_name": "Admin",
                "avatar_url": "mxc://example.org/admin",
                "role": "Administrator",
                "presence": "Online",
                "power_level": 100,
                "is_creator": false,
                "membership": "Joined"
            }),
            json!({
                "user_id": "@moderator:example.org",
                "display_name": null,
                "avatar_url": "mxc://example.org/mod",
                "role": "Moderator",
                "presence": "Unavailable",
                "power_level": 50,
                "is_creator": false,
                "membership": "Joined"
            }),
            json!({
                "user_id": "@helper:example.org",
                "display_name": "Helper",
                "avatar_url": null,
                "role": "Member",
                "presence": "Offline",
                "power_level": 25,
                "is_creator": false,
                "membership": "Invited"
            }),
            json!({
                "user_id": "@unknown:example.org",
                "display_name": null,
                "avatar_url": null,
                "role": "Member",
                "presence": "Unknown",
                "power_level": 0,
                "is_creator": false,
                "membership": "Joined"
            }),
        ] {
            assert_round_trip::<MemberInfo>(wire);
        }
    }

    #[test]
    fn member_info_round_trips_explicit_memberships_and_defaults_legacy_payloads() {
        for membership in ["Joined", "Invited", "Knocked", "Left", "Banned", "Unknown"] {
            assert_round_trip::<MemberInfo>(json!({
                "user_id": "@alice:example.org",
                "display_name": "Alice",
                "avatar_url": null,
                "role": "Member",
                "presence": "Unknown",
                "power_level": 0,
                "is_creator": false,
                "membership": membership
            }));
        }

        let legacy = json!({
            "user_id": "@legacy:example.org",
            "display_name": "Legacy",
            "avatar_url": null,
            "role": "Member",
            "presence": "Offline",
            "power_level": 0,
            "is_creator": false
        });
        let decoded: MemberInfo =
            serde_json::from_value(legacy).expect("legacy member payload without membership");
        assert_eq!(decoded.membership, RoomMembership::Joined);
        assert_eq!(
            serde_json::to_value(decoded).expect("member info should always emit membership"),
            json!({
                "user_id": "@legacy:example.org",
                "display_name": "Legacy",
                "avatar_url": null,
                "role": "Member",
                "presence": "Offline",
                "power_level": 0,
                "is_creator": false,
                "membership": "Joined"
            })
        );
    }
}

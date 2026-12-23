//! Wire request contracts for space commands.

// Concrete DTO identifiers stay `A` so Serde preserves the legacy anonymous-struct diagnostics.
mod client_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::spaces::routing) struct A {
        pub(in crate::commands::spaces::routing) client_id: String,
    }
}
pub(super) use client_request::A as ClientRequest;

mod set_space_order_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::spaces::routing) struct A {
        pub(in crate::commands::spaces::routing) client_id: String,
        pub(in crate::commands::spaces::routing) ordered_space_ids: Vec<String>,
    }
}
pub(super) use set_space_order_request::A as SetSpaceOrderRequest;

// Current renderers use named options. Keep the original positional layouts
// and their Serde diagnostics for older bridge clients.
#[derive(serde::Deserialize)]
#[serde(try_from = "serde_json::Value")]
pub(super) struct RailRequest {
    pub(super) client: ClientRequest,
    pub(super) legacy_order: Vec<String>,
}

impl TryFrom<serde_json::Value> for RailRequest {
    type Error = serde_json::Error;

    fn try_from(mut value: serde_json::Value) -> Result<Self, Self::Error> {
        let legacy_order = take_option(&mut value, "legacyOrder")?.unwrap_or_default();
        Ok(Self {
            client: serde_json::from_value(value)?,
            legacy_order,
        })
    }
}

#[derive(serde::Deserialize)]
#[serde(try_from = "serde_json::Value")]
pub(super) struct ReorderRequest {
    pub(super) order: SetSpaceOrderRequest,
    pub(super) generation: Option<u64>,
}

impl TryFrom<serde_json::Value> for ReorderRequest {
    type Error = serde_json::Error;

    fn try_from(mut value: serde_json::Value) -> Result<Self, Self::Error> {
        let generation = take_option(&mut value, "generation")?;
        Ok(Self {
            order: serde_json::from_value(value)?,
            generation,
        })
    }
}

fn take_option<T: serde::de::DeserializeOwned>(
    value: &mut serde_json::Value,
    key: &str,
) -> Result<Option<T>, serde_json::Error> {
    value
        .as_object_mut()
        .and_then(|object| object.remove(key))
        .map(serde_json::from_value)
        .transpose()
}

mod space_child_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::spaces::routing) struct A {
        pub(in crate::commands::spaces::routing) client_id: String,
        pub(in crate::commands::spaces::routing) parent_space_id: String,
        pub(in crate::commands::spaces::routing) child_id: String,
    }
}
pub(super) use space_child_request::A as SpaceChildRequest;

mod client_space_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::spaces::routing) struct A {
        pub(in crate::commands::spaces::routing) client_id: String,
        pub(in crate::commands::spaces::routing) space_id: String,
    }
}
pub(super) use client_space_request::A as ClientSpaceRequest;

mod space_branch_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::spaces::routing) struct A {
        pub(in crate::commands::spaces::routing) client_id: String,
        pub(in crate::commands::spaces::routing) branch_id: String,
    }
}
pub(super) use space_branch_request::A as SpaceBranchRequest;

mod space_user_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::spaces::routing) struct A {
        pub(in crate::commands::spaces::routing) client_id: String,
        pub(in crate::commands::spaces::routing) space_id: String,
        pub(in crate::commands::spaces::routing) user_id: String,
    }
}
pub(super) use space_user_request::A as SpaceUserRequest;

mod ban_space_user_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::spaces::routing) struct A {
        pub(in crate::commands::spaces::routing) client_id: String,
        pub(in crate::commands::spaces::routing) space_id: String,
        pub(in crate::commands::spaces::routing) user_id: String,
        pub(in crate::commands::spaces::routing) reason: Option<String>,
    }
}
pub(super) use ban_space_user_request::A as BanSpaceUserRequest;

mod set_space_avatar_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::spaces::routing) struct A {
        pub(in crate::commands::spaces::routing) client_id: String,
        pub(in crate::commands::spaces::routing) space_id: String,
        pub(in crate::commands::spaces::routing) avatar_bytes: Option<Vec<u8>>,
        pub(in crate::commands::spaces::routing) avatar_mime_type: Option<String>,
    }
}
pub(super) use set_space_avatar_request::A as SetSpaceAvatarRequest;

mod set_space_avatar_file_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::spaces::routing) struct A {
        pub(in crate::commands::spaces::routing) client_id: String,
        pub(in crate::commands::spaces::routing) space_id: String,
        pub(in crate::commands::spaces::routing) path: String,
        pub(in crate::commands::spaces::routing) mime_type: String,
        #[serde(default)]
        pub(in crate::commands::spaces::routing) skip_metadata_stripping: bool,
    }
}
pub(super) use set_space_avatar_file_request::A as SetSpaceAvatarFileRequest;

mod set_space_banner_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::spaces::routing) struct A {
        pub(in crate::commands::spaces::routing) client_id: String,
        pub(in crate::commands::spaces::routing) space_id: String,
        pub(in crate::commands::spaces::routing) banner_bytes: Option<Vec<u8>>,
        pub(in crate::commands::spaces::routing) banner_mime_type: Option<String>,
    }
}
pub(super) use set_space_banner_request::A as SetSpaceBannerRequest;

mod set_space_join_rule_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::spaces::routing) struct A {
        pub(in crate::commands::spaces::routing) client_id: String,
        pub(in crate::commands::spaces::routing) space_id: String,
        pub(in crate::commands::spaces::routing) join_rule: tungstn_ipc_types::SpaceJoinRule,
    }
}
pub(super) use set_space_join_rule_request::A as SetSpaceJoinRuleRequest;

mod set_space_guest_access_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::spaces::routing) struct A {
        pub(in crate::commands::spaces::routing) client_id: String,
        pub(in crate::commands::spaces::routing) space_id: String,
        pub(in crate::commands::spaces::routing) guest_access: tungstn_ipc_types::SpaceGuestAccess,
    }
}
pub(super) use set_space_guest_access_request::A as SetSpaceGuestAccessRequest;

mod set_space_history_visibility_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::spaces::routing) struct A {
        pub(in crate::commands::spaces::routing) client_id: String,
        pub(in crate::commands::spaces::routing) space_id: String,
        pub(in crate::commands::spaces::routing) history_visibility:
            tungstn_ipc_types::SpaceHistoryVisibility,
    }
}
pub(super) use set_space_history_visibility_request::A as SetSpaceHistoryVisibilityRequest;

mod set_space_canonical_alias_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::spaces::routing) struct A {
        pub(in crate::commands::spaces::routing) client_id: String,
        pub(in crate::commands::spaces::routing) space_id: String,
        pub(in crate::commands::spaces::routing) canonical_alias: Option<String>,
    }
}
pub(super) use set_space_canonical_alias_request::A as SetSpaceCanonicalAliasRequest;

mod space_alias_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::spaces::routing) struct A {
        pub(in crate::commands::spaces::routing) client_id: String,
        pub(in crate::commands::spaces::routing) space_id: String,
        pub(in crate::commands::spaces::routing) alias: String,
    }
}
pub(super) use space_alias_request::A as SpaceAliasRequest;

mod set_space_directory_visibility_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::spaces::routing) struct A {
        pub(in crate::commands::spaces::routing) client_id: String,
        pub(in crate::commands::spaces::routing) space_id: String,
        pub(in crate::commands::spaces::routing) visibility:
            tungstn_ipc_types::RoomDirectoryVisibility,
    }
}
pub(super) use set_space_directory_visibility_request::A as SetSpaceDirectoryVisibilityRequest;

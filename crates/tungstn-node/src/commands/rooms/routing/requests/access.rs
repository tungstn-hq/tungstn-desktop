//! Room creation, discovery, and knock request contracts.

mod create_room_entry_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) request: tungstn_ipc_types::CreateRoomRequest,
    }
}
pub(in crate::commands::rooms::routing) use create_room_entry_request::A as CreateRoomEntryRequest;

mod optional_client_address_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: Option<String>,
        pub(in crate::commands::rooms::routing) address: String,
    }
}
pub(in crate::commands::rooms::routing) use optional_client_address_request::A as OptionalClientAddressRequest;

mod knock_room_by_address_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: Option<String>,
        pub(in crate::commands::rooms::routing) address: String,
        pub(in crate::commands::rooms::routing) reason: Option<String>,
    }
}
pub(in crate::commands::rooms::routing) use knock_room_by_address_request::A as KnockRoomByAddressRequest;

mod client_user_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) user_id: String,
    }
}
pub(in crate::commands::rooms::routing) use client_user_request::A as ClientUserRequest;

mod optional_client_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: Option<String>,
    }
}
pub(in crate::commands::rooms::routing) use optional_client_request::A as OptionalClientRequest;

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn positional_string_fields_keep_access_wire_order() {
        let address: OptionalClientAddressRequest =
            serde_json::from_value(json!(["address-client", "address"])).expect("address request");
        assert_eq!(address.client_id.as_deref(), Some("address-client"));
        assert_eq!(address.address, "address");

        let knock: KnockRoomByAddressRequest =
            serde_json::from_value(json!(["knock-client", "knock-address", "knock-reason"]))
                .expect("knock request");
        assert_eq!(knock.client_id.as_deref(), Some("knock-client"));
        assert_eq!(knock.address, "knock-address");
        assert_eq!(knock.reason.as_deref(), Some("knock-reason"));

        let direct: ClientUserRequest =
            serde_json::from_value(json!(["direct-client", "direct-user"]))
                .expect("direct message request");
        assert_eq!(direct.client_id, "direct-client");
        assert_eq!(direct.user_id, "direct-user");
    }
}

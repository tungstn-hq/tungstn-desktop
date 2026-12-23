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

mod join_room_by_address_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: Option<String>,
        pub(in crate::commands::rooms::routing) address: String,
        #[serde(default)]
        pub(in crate::commands::rooms::routing) operation_id: Option<String>,
    }
}
pub(in crate::commands::rooms::routing) use join_room_by_address_request::A as JoinRoomByAddressRequest;

mod cancel_room_join_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) operation_id: String,
    }
}
pub(in crate::commands::rooms::routing) use cancel_room_join_request::A as CancelRoomJoinRequest;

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

        let join_without_op: JoinRoomByAddressRequest =
            serde_json::from_value(json!(["join-client", "#room:example.org"]))
                .expect("2-arg join request");
        assert_eq!(join_without_op.client_id.as_deref(), Some("join-client"));
        assert_eq!(join_without_op.address, "#room:example.org");
        assert_eq!(join_without_op.operation_id, None);

        let join_with_op: JoinRoomByAddressRequest =
            serde_json::from_value(json!(["join-client", "#room:example.org", "op-123"]))
                .expect("3-arg join request");
        assert_eq!(join_with_op.client_id.as_deref(), Some("join-client"));
        assert_eq!(join_with_op.address, "#room:example.org");
        assert_eq!(join_with_op.operation_id.as_deref(), Some("op-123"));

        let cancel: CancelRoomJoinRequest =
            serde_json::from_value(json!(["op-123"])).expect("cancel join request");
        assert_eq!(cancel.operation_id, "op-123");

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

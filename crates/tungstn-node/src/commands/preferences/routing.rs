//! Typed wire contract and static router for preference commands.

use tungstn_core::config::PreferenceStore;
use tungstn_ipc_types::PreferenceValue;

use crate::error::Result;

// The concrete DTO identifiers stay `A` so Serde preserves both the legacy anonymous-struct
// wording and its positional `with N elements` suffix. Meaningful aliases keep routing readable.
mod get_preference_request {
    #[derive(serde::Deserialize)]
    pub(super) struct A {
        pub(super) key: String,
    }
}
use get_preference_request::A as GetPreferenceRequest;

mod set_preference_request {
    #[derive(serde::Deserialize)]
    pub(super) struct A {
        pub(super) key: String,
        pub(super) value: tungstn_ipc_types::PreferenceValue,
    }
}
use set_preference_request::A as SetPreferenceRequest;

fn handle_get_preference(
    preferences: &PreferenceStore,
    request: GetPreferenceRequest,
) -> Result<PreferenceValue> {
    Ok(super::get_preference(preferences, request.key))
}

fn handle_set_preference(
    preferences: &PreferenceStore,
    request: SetPreferenceRequest,
) -> Result<()> {
    super::set_preference(preferences, request.key, request.value);
    Ok(())
}

crate::command_registry::declare_sync_commands! {
    context: PreferenceStore;
    GET_PREFERENCE {
        visibility: Public,
        id: "get_preference",
        request: GetPreferenceRequest,
        response: PreferenceValue,
        handler: handle_get_preference
    },
    SET_PREFERENCE {
        visibility: Public,
        id: "set_preference",
        request: SetPreferenceRequest,
        response: (),
        handler: handle_set_preference
    },
}

#[cfg(test)]
mod routing_tests;

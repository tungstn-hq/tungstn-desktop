//! Preference commands.

pub(crate) mod routing;

use tungstn_core::config::PreferenceStore;
use tungstn_ipc_types::PreferenceValue;

fn get_preference(preferences: &PreferenceStore, key: String) -> PreferenceValue {
    preferences.get(&key)
}

fn set_preference(preferences: &PreferenceStore, key: String, value: PreferenceValue) {
    preferences.set(&key, value);
}

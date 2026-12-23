#![recursion_limit = "256"]
#![cfg_attr(
    all(test, target_os = "macos"),
    allow(
        linker_messages,
        reason = "macOS compact-unwind metadata exceeds 16 MiB in the Matrix SDK test binary; linker falls back to DWARF __eh_frame unwinding"
    )
)]

mod client_capability_api;
mod config_api;
mod desktop_messaging_baseline;
mod member_types_api;
mod notification_types_api;
mod protected_profile;
mod room_emoticon_pack_crud;
mod room_member_reads;
mod room_power_level_tags;
mod room_power_levels;
#[cfg(feature = "loopback-test-fixtures")]
mod room_replacement_access;
mod room_settings_name_topic;
mod room_space_avatar;
mod room_space_moderation;
mod room_timeline_messaging;
mod room_timeline_receipts;
mod room_types_api;
mod space_hierarchy_ownership;
mod sync_types_api;
mod verification_types_api;
mod voip_types_api;

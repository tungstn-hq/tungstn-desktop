//! Ordered command catalog composed from domain-owned command metadata.

use crate::command_registry::{
    CommandSpec, CommandSpecSlice, CommandVisibility, collect_command_ids, collect_command_specs,
    count_command_ids, count_command_specs,
};
use crate::commands::{
    auth, desktop_integration, ignored_users, media, notifications, preferences, profile, rooms,
    search, spaces, sync, verification, voip,
};

#[cfg(test)]
pub(crate) const DOMAIN_COMMAND_SPECS: &[&[CommandSpec]] = &[
    auth::routing::COMMAND_SPECS,
    preferences::routing::COMMAND_SPECS,
    sync::routing::COMMAND_SPECS,
    notifications::routing::COMMAND_SPECS,
    ignored_users::routing::COMMAND_SPECS,
    search::routing::COMMAND_SPECS,
    media::routing::COMMAND_SPECS,
    desktop_integration::routing::COMMAND_SPECS,
    voip::routing::COMMAND_SPECS,
    spaces::routing::COMMAND_SPECS,
    profile::routing::COMMAND_SPECS,
    verification::routing::COMMAND_SPECS,
    rooms::routing::COMMAND_SPECS,
];

const COMMAND_SPEC_SLICES: &[CommandSpecSlice] = &[
    CommandSpecSlice::all(auth::routing::COMMAND_SPECS),
    CommandSpecSlice::all(sync::routing::COMMAND_SPECS),
    CommandSpecSlice::all(notifications::routing::COMMAND_SPECS),
    CommandSpecSlice::all(search::routing::COMMAND_SPECS),
    CommandSpecSlice::all(rooms::routing::COMMAND_SPECS),
    CommandSpecSlice::all(profile::routing::COMMAND_SPECS),
    CommandSpecSlice::all(ignored_users::routing::COMMAND_SPECS),
    CommandSpecSlice::all(spaces::routing::COMMAND_SPECS),
    CommandSpecSlice::all(preferences::routing::COMMAND_SPECS),
    CommandSpecSlice::all(desktop_integration::routing::COMMAND_SPECS),
    CommandSpecSlice::all(verification::routing::COMMAND_SPECS),
    CommandSpecSlice::all(media::routing::COMMAND_SPECS),
    CommandSpecSlice::all(voip::routing::COMMAND_SPECS),
];

const COMMAND_COUNT: usize = count_command_specs(COMMAND_SPEC_SLICES);
const COMMAND_SPEC_ARRAY: [CommandSpec; COMMAND_COUNT] = collect_command_specs(COMMAND_SPEC_SLICES);
const PUBLIC_COMMAND_COUNT: usize =
    count_command_ids(&COMMAND_SPEC_ARRAY, CommandVisibility::Public);
const PRIVATE_COMMAND_COUNT: usize =
    count_command_ids(&COMMAND_SPEC_ARRAY, CommandVisibility::Private);

const CORE_COMMAND_ID_ARRAY: [&str; PUBLIC_COMMAND_COUNT] =
    collect_command_ids(&COMMAND_SPEC_ARRAY, CommandVisibility::Public);
const PRIVATE_COMMAND_ID_ARRAY: [&str; PRIVATE_COMMAND_COUNT] =
    collect_command_ids(&COMMAND_SPEC_ARRAY, CommandVisibility::Private);

#[cfg(test)]
pub(crate) const COMMAND_SPECS: &[CommandSpec] = &COMMAND_SPEC_ARRAY;
pub(crate) const CORE_COMMAND_IDS: &[&str] = &CORE_COMMAND_ID_ARRAY;
pub(crate) const PRIVATE_COMMAND_IDS: &[&str] = &PRIVATE_COMMAND_ID_ARRAY;

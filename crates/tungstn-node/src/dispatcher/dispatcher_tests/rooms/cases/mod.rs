mod access;
mod messaging;
mod notifications;
mod power_moderation;
mod settings;

use super::CommandCase;

pub(super) fn command_cases() -> Vec<CommandCase> {
    messaging::command_cases()
        .into_iter()
        .chain(power_moderation::command_cases())
        .chain(settings::command_cases())
        .chain(notifications::command_cases())
        .chain(access::command_cases())
        .collect()
}

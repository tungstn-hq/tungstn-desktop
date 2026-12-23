//! Thin registry adapters grouped by room-command responsibility.

mod access;
mod emoticons;
mod messaging;
mod notifications;
mod power_moderation;
mod settings;
mod timeline;

pub(super) use access::*;
pub(super) use emoticons::*;
pub(super) use messaging::*;
pub(super) use notifications::*;
pub(super) use power_moderation::*;
pub(super) use settings::*;
pub(super) use timeline::*;

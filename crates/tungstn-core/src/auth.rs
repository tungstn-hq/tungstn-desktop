//! Authentication module.
//!
//! Handles homeserver resolution, login flows (password, SSO),
//! session persistence, and logout.

#[cfg(test)]
mod characterization_tests;
pub(crate) mod client_factory;
mod homeserver;
mod login;
pub(crate) mod oauth;
pub(crate) mod qr;
pub use qr::{QrLogin, QrLoginFailure, QrLoginOutcome, QrLoginProgress};
mod password_change;
mod password_reset;
#[cfg(test)]
mod password_reset_characterization_tests;
#[cfg(test)]
mod persistent_factory_tests;
#[cfg(test)]
mod persistent_login_characterization_tests;
mod registration;
mod session;
pub(crate) use session::store::{SessionStoreId, session_store_path};
#[cfg(test)]
mod session_invalidation_tests;
pub(crate) mod sso;
#[cfg(test)]
pub(crate) mod test_support;

#[cfg(test)]
use crate::error::Result;

pub use tungstn_ipc_types::{HomeserverInfo, PasswordResetEmailResult, SsoFlow};

//! Platform-neutral color, CPU layout and authenticated release identity.

use crate::PRESENTATION_PROTOCOL_VERSION;
use serde::{Deserialize, Serialize};

pub const MAX_CPU_PIXELS: u64 = 3840 * 2160;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Color {
    /// H.273 values, not a guess derived from resolution. Two means unspecified.
    pub primaries: u8,
    pub transfer: u8,
    pub matrix: u8,
    pub full_range: Option<bool>,
}

impl Default for Color {
    fn default() -> Self {
        Self {
            primaries: 2,
            transfer: 2,
            matrix: 2,
            full_range: None,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Release {
    pub version: u16,
    pub nonce: [u8; 16],
    pub generation: u64,
    pub token: u64,
    pub import_failed: bool,
    pub import_succeeded: bool,
    pub import_device: Option<String>,
}

impl Release {
    pub fn valid(&self, nonce: &[u8; 16]) -> bool {
        self.version == PRESENTATION_PROTOCOL_VERSION
            && crate::nonce_matches(&self.nonce, nonce)
            && self.generation != 0
            && self.token != 0
            && !(self.import_failed && self.import_succeeded)
            && self.import_device.as_ref().is_none_or(|device| {
                self.import_succeeded && device.len() <= 128 && device.is_ascii()
            })
    }
}

pub fn i420_size(width: u32, height: u32) -> u64 {
    u64::from(width) * u64::from(height)
        + 2 * u64::from(width.div_ceil(2)) * u64::from(height.div_ceil(2))
}

pub fn parse_nonce(hex: &str) -> Result<[u8; 16], &'static str> {
    if hex.len() != 32 || !hex.is_ascii() {
        return Err("invalid nonce");
    }
    let mut nonce = [0; 16];
    for (index, byte) in nonce.iter_mut().enumerate() {
        *byte =
            u8::from_str_radix(&hex[index * 2..index * 2 + 2], 16).map_err(|_| "invalid nonce")?;
    }
    Ok(nonce)
}

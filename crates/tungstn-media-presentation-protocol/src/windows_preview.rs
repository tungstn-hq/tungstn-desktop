//! Control messages and constants for the Windows zero-decode local preview pipe between
//! `tungstn-node` and `tungstn-video-worker`.

use serde::{Deserialize, Serialize};

use crate::{PRESENTATION_NONCE_SIZE, PRESENTATION_PROTOCOL_VERSION, windows::Release};

/// Fixed 8-byte magic prefix written to the worker's `stdin` immediately before the 16-byte
/// `preview_nonce` when `--preview-pipe` is passed.
pub const PREVIEW_STDIN_MAGIC: &[u8; 8] = b"TGPREV01";

/// Exact byte length of the `stdin` preview bootstrap prefix (`PREVIEW_STDIN_MAGIC` + 16-byte nonce).
pub const PREVIEW_STDIN_PREFIX_LEN: usize = PREVIEW_STDIN_MAGIC.len() + PRESENTATION_NONCE_SIZE;

/// Maximum concurrent immutable local-preview leases held in flight between worker, `tungstn-node`,
/// and Electron's presenter.
pub const MAX_LOCAL_PREVIEW_LEASES: usize = 3;

const _: () = assert!(MAX_LOCAL_PREVIEW_LEASES <= crate::leases::MAX_TRACK_LEASES);

/// Maximum ASCII byte length accepted for `target_gpu_device` (for example `pci:10de:2520`).
pub const MAX_TARGET_GPU_DEVICE_LEN: usize = 128;

/// Control messages sent from `tungstn-node` to `tungstn-video-worker` over the private owner-only
/// local preview named pipe.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub enum PreviewControl {
    Configure {
        version: u16,
        nonce: [u8; PRESENTATION_NONCE_SIZE],
        target_gpu_device: Option<String>,
        enabled: bool,
    },
    SetEnabled {
        version: u16,
        nonce: [u8; PRESENTATION_NONCE_SIZE],
        enabled: bool,
    },
    Release {
        release: Release,
    },
}

impl PreviewControl {
    /// Validates protocol version, constant-time nonce match, and bounded ASCII device metadata.
    pub fn validate(
        &self,
        expected_nonce: &[u8; PRESENTATION_NONCE_SIZE],
    ) -> Result<(), &'static str> {
        match self {
            Self::Configure {
                version,
                nonce,
                target_gpu_device,
                ..
            } => {
                if *version != PRESENTATION_PROTOCOL_VERSION
                    || !crate::nonce_matches(nonce, expected_nonce)
                {
                    return Err("preview control version or nonce mismatch");
                }
                if let Some(device) = target_gpu_device
                    && (device.len() > MAX_TARGET_GPU_DEVICE_LEN || !device.is_ascii())
                {
                    return Err("invalid preview target GPU device");
                }
                Ok(())
            }
            Self::SetEnabled { version, nonce, .. } => {
                if *version != PRESENTATION_PROTOCOL_VERSION
                    || !crate::nonce_matches(nonce, expected_nonce)
                {
                    return Err("preview control version or nonce mismatch");
                }
                Ok(())
            }
            Self::Release { release } => {
                if !release.valid(expected_nonce) {
                    return Err("invalid preview frame release");
                }
                Ok(())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NONCE: [u8; PRESENTATION_NONCE_SIZE] = [0x42; PRESENTATION_NONCE_SIZE];

    fn valid_release() -> Release {
        Release {
            version: PRESENTATION_PROTOCOL_VERSION,
            nonce: NONCE,
            generation: 1,
            token: 1,
            import_failed: false,
            import_succeeded: true,
            import_device: Some("pci:10de:2520".into()),
        }
    }

    #[test]
    fn constants_match_wire_contract() {
        assert_eq!(PREVIEW_STDIN_MAGIC, b"TGPREV01");
        assert_eq!(PREVIEW_STDIN_PREFIX_LEN, 24);
        assert_eq!(MAX_LOCAL_PREVIEW_LEASES, 3);
    }

    #[test]
    fn configure_validates_version_nonce_and_device_bounds() {
        let valid = PreviewControl::Configure {
            version: PRESENTATION_PROTOCOL_VERSION,
            nonce: NONCE,
            target_gpu_device: Some("pci:10de:2520".into()),
            enabled: true,
        };
        assert_eq!(valid.validate(&NONCE), Ok(()));
        let encoded = serde_json::to_vec(&valid).expect("serialize configure");
        let decoded: PreviewControl = serde_json::from_slice(&encoded).expect("deserialize");
        assert_eq!(decoded, valid);

        let wrong_nonce = PreviewControl::Configure {
            version: PRESENTATION_PROTOCOL_VERSION,
            nonce: [0x11; PRESENTATION_NONCE_SIZE],
            target_gpu_device: Some("pci:10de:2520".into()),
            enabled: true,
        };
        assert!(wrong_nonce.validate(&NONCE).is_err());

        let wrong_version = PreviewControl::Configure {
            version: PRESENTATION_PROTOCOL_VERSION - 1,
            nonce: NONCE,
            target_gpu_device: Some("pci:10de:2520".into()),
            enabled: true,
        };
        assert!(wrong_version.validate(&NONCE).is_err());

        let max_len = PreviewControl::Configure {
            version: PRESENTATION_PROTOCOL_VERSION,
            nonce: NONCE,
            target_gpu_device: Some("a".repeat(MAX_TARGET_GPU_DEVICE_LEN)),
            enabled: true,
        };
        assert_eq!(max_len.validate(&NONCE), Ok(()));

        let oversized = PreviewControl::Configure {
            version: PRESENTATION_PROTOCOL_VERSION,
            nonce: NONCE,
            target_gpu_device: Some("a".repeat(MAX_TARGET_GPU_DEVICE_LEN + 1)),
            enabled: true,
        };
        assert!(oversized.validate(&NONCE).is_err());

        let non_ascii = PreviewControl::Configure {
            version: PRESENTATION_PROTOCOL_VERSION,
            nonce: NONCE,
            target_gpu_device: Some("pci:10de:é".into()),
            enabled: true,
        };
        assert!(non_ascii.validate(&NONCE).is_err());
    }

    #[test]
    fn set_enabled_and_release_validate_strictly() {
        let enabled = PreviewControl::SetEnabled {
            version: PRESENTATION_PROTOCOL_VERSION,
            nonce: NONCE,
            enabled: false,
        };
        assert_eq!(enabled.validate(&NONCE), Ok(()));
        assert!(enabled.validate(&[0x99; PRESENTATION_NONCE_SIZE]).is_err());

        let bad_version = PreviewControl::SetEnabled {
            version: PRESENTATION_PROTOCOL_VERSION + 1,
            nonce: NONCE,
            enabled: true,
        };
        assert!(bad_version.validate(&NONCE).is_err());

        let release = PreviewControl::Release {
            release: valid_release(),
        };
        assert_eq!(release.validate(&NONCE), Ok(()));
        assert!(release.validate(&[0x00; PRESENTATION_NONCE_SIZE]).is_err());

        let mut bad_release = valid_release();
        bad_release.import_failed = true;
        assert!(
            PreviewControl::Release {
                release: bad_release,
            }
            .validate(&NONCE)
            .is_err()
        );
    }

    #[test]
    fn unknown_wire_fields_are_rejected_for_every_variant() {
        let variants = [
            PreviewControl::Configure {
                version: PRESENTATION_PROTOCOL_VERSION,
                nonce: NONCE,
                target_gpu_device: None,
                enabled: false,
            },
            PreviewControl::SetEnabled {
                version: PRESENTATION_PROTOCOL_VERSION,
                nonce: NONCE,
                enabled: true,
            },
            PreviewControl::Release {
                release: valid_release(),
            },
        ];

        for variant in variants {
            let mut value = serde_json::to_value(&variant).expect("to_value");
            let obj = value
                .as_object_mut()
                .expect("enum externally tagged object");
            let (_, inner) = obj.iter_mut().next().expect("variant entry");
            inner
                .as_object_mut()
                .expect("variant payload object")
                .insert("unexpected_field".into(), serde_json::json!(true));
            assert!(
                serde_json::from_value::<PreviewControl>(value).is_err(),
                "unknown field must fail closed for {variant:?}"
            );
        }
    }
}

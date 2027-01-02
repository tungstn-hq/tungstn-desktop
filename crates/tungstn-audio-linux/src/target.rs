//! Compact, validated JSON wire schema for Linux screen-audio capture targets.

use serde::{Deserialize, Serialize};

use crate::procfs::{ProcessIdentity, validate_instance_id};

/// Wire protocol upper bound for `WorkerScreenAudioTarget` object and label strings.
pub(crate) const MAX_TARGET_WIRE_BYTES: usize = 512;

const TARGET_SCHEMA_VERSION: u8 = 1;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "m", deny_unknown_fields)]
enum TargetWirePayload {
    #[serde(rename = "sys")]
    System {
        v: u8,
        own: u32,
        ost: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        root: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rst: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tag: Option<String>,
    },
    #[serde(rename = "app")]
    App {
        v: u8,
        obj: String,
        own: u32,
        ost: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        root: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rst: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tag: Option<String>,
    },
}

/// Validated, strongly typed capture target identity parsed from [`ScreenAudioCaptureTarget`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum TargetIdentity {
    System {
        owner: ProcessIdentity,
        root: Option<ProcessIdentity>,
        instance_tag: Option<String>,
    },
    App {
        target_object: String,
        owner: ProcessIdentity,
        root: Option<ProcessIdentity>,
        instance_tag: Option<String>,
    },
}

impl TargetIdentity {
    pub(crate) const fn owner(&self) -> ProcessIdentity {
        match self {
            Self::System { owner, .. } | Self::App { owner, .. } => *owner,
        }
    }

    pub(crate) const fn root(&self) -> Option<ProcessIdentity> {
        match self {
            Self::System { root, .. } | Self::App { root, .. } => *root,
        }
    }

    pub(crate) fn instance_tag(&self) -> Option<&str> {
        match self {
            Self::System { instance_tag, .. } | Self::App { instance_tag, .. } => {
                instance_tag.as_deref()
            }
        }
    }
}

/// Validated native Linux capture target crossing the worker protocol boundary.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScreenAudioCaptureTarget {
    target_object: Box<str>,
    label: Box<str>,
    identity: TargetIdentity,
}

impl ScreenAudioCaptureTarget {
    /// Validate and construct a target from its serialized wire descriptor and display label.
    pub fn new(target_object: impl Into<Box<str>>, label: impl Into<Box<str>>) -> Option<Self> {
        let target_object = target_object.into();
        let label = label.into();
        if target_object.is_empty()
            || target_object.len() > MAX_TARGET_WIRE_BYTES
            || label.trim().is_empty()
            || label.len() > MAX_TARGET_WIRE_BYTES
        {
            return None;
        }
        let payload: TargetWirePayload = serde_json::from_str(&target_object).ok()?;
        let identity = validate_payload(payload)?;
        Some(Self {
            target_object,
            label,
            identity,
        })
    }

    pub(crate) fn from_system(
        owner: ProcessIdentity,
        root: Option<ProcessIdentity>,
        instance_tag: Option<String>,
        label: impl Into<Box<str>>,
    ) -> Option<Self> {
        let (root_pid, root_start) = split_optional_identity(root);
        let payload = TargetWirePayload::System {
            v: TARGET_SCHEMA_VERSION,
            own: owner.pid,
            ost: owner.start_ticks,
            root: root_pid,
            rst: root_start,
            tag: instance_tag,
        };
        let json = serde_json::to_string(&payload).ok()?;
        Self::new(json, label)
    }

    pub(crate) fn from_app(
        pipewire_target_object: String,
        owner: ProcessIdentity,
        root: Option<ProcessIdentity>,
        instance_tag: Option<String>,
        label: impl Into<Box<str>>,
    ) -> Option<Self> {
        let (root_pid, root_start) = split_optional_identity(root);
        let payload = TargetWirePayload::App {
            v: TARGET_SCHEMA_VERSION,
            obj: pipewire_target_object,
            own: owner.pid,
            ost: owner.start_ticks,
            root: root_pid,
            rst: root_start,
            tag: instance_tag,
        };
        let json = serde_json::to_string(&payload).ok()?;
        Self::new(json, label)
    }

    pub fn target_object(&self) -> &str {
        &self.target_object
    }

    pub fn label(&self) -> &str {
        &self.label
    }

    pub(crate) fn identity(&self) -> &TargetIdentity {
        &self.identity
    }
}

fn split_optional_identity(identity: Option<ProcessIdentity>) -> (Option<u32>, Option<u64>) {
    match identity {
        Some(id) => (Some(id.pid), Some(id.start_ticks)),
        None => (None, None),
    }
}

fn validate_optional_root(root: Option<u32>, rst: Option<u64>) -> Option<Option<ProcessIdentity>> {
    match (root, rst) {
        (None, None) => Some(None),
        (Some(pid), Some(start_ticks)) if pid > 0 && start_ticks > 0 => {
            Some(Some(ProcessIdentity { pid, start_ticks }))
        }
        _ => None,
    }
}

fn validate_optional_tag(tag: Option<String>) -> Option<Option<String>> {
    match tag {
        None => Some(None),
        Some(ref raw) if raw.is_empty() => None,
        Some(raw) => validate_instance_id(Some(&raw)).ok(),
    }
}

fn validate_payload(payload: TargetWirePayload) -> Option<TargetIdentity> {
    match payload {
        TargetWirePayload::System {
            v,
            own,
            ost,
            root,
            rst,
            tag,
        } => {
            if v != TARGET_SCHEMA_VERSION || own == 0 || ost == 0 {
                return None;
            }
            let validated_root = validate_optional_root(root, rst)?;
            let validated_tag = validate_optional_tag(tag)?;
            Some(TargetIdentity::System {
                owner: ProcessIdentity {
                    pid: own,
                    start_ticks: ost,
                },
                root: validated_root,
                instance_tag: validated_tag,
            })
        }
        TargetWirePayload::App {
            v,
            obj,
            own,
            ost,
            root,
            rst,
            tag,
        } => {
            if v != TARGET_SCHEMA_VERSION || obj.trim().is_empty() || own == 0 || ost == 0 {
                return None;
            }
            let validated_root = validate_optional_root(root, rst)?;
            let validated_tag = validate_optional_tag(tag)?;
            Some(TargetIdentity::App {
                target_object: obj,
                owner: ProcessIdentity {
                    pid: own,
                    start_ticks: ost,
                },
                root: validated_root,
                instance_tag: validated_tag,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{MAX_TARGET_WIRE_BYTES, ScreenAudioCaptureTarget, TargetIdentity};
    use crate::procfs::ProcessIdentity;

    #[test]
    fn round_trips_compact_system_and_app_targets() {
        let owner = ProcessIdentity {
            pid: 1234,
            start_ticks: 99_887,
        };
        let root = ProcessIdentity {
            pid: 1200,
            start_ticks: 99_500,
        };
        let tag = "0123456789abcdef0123456789abcdef".to_owned();

        let sys = ScreenAudioCaptureTarget::from_system(
            owner,
            Some(root),
            Some(tag.clone()),
            "System audio (excluding Tungstn)",
        )
        .expect("valid system target");
        assert!(sys.target_object().len() <= MAX_TARGET_WIRE_BYTES);
        let reparsed_sys = ScreenAudioCaptureTarget::new(sys.target_object(), sys.label())
            .expect("reparse system target");
        assert_eq!(
            reparsed_sys.identity(),
            &TargetIdentity::System {
                owner,
                root: Some(root),
                instance_tag: Some(tag.clone()),
            }
        );

        let app = ScreenAudioCaptureTarget::from_app(
            "4096".to_owned(),
            owner,
            None,
            Some(tag.clone()),
            "Firefox",
        )
        .expect("valid app target");
        assert!(app.target_object().len() <= MAX_TARGET_WIRE_BYTES);
        let reparsed_app = ScreenAudioCaptureTarget::new(app.target_object(), app.label())
            .expect("reparse app target");
        assert_eq!(
            reparsed_app.identity(),
            &TargetIdentity::App {
                target_object: "4096".to_owned(),
                owner,
                root: None,
                instance_tag: Some(tag),
            }
        );
    }

    #[test]
    fn rejects_invalid_versions_zero_ids_unpaired_root_unknown_fields_and_oversized_payloads() {
        // Legacy raw serial is rejected by strict JSON wire schema.
        assert!(ScreenAudioCaptureTarget::new("2251", "Firefox").is_none());
        // Bad version.
        assert!(
            ScreenAudioCaptureTarget::new(r#"{"m":"sys","v":2,"own":10,"ost":20}"#, "System")
                .is_none()
        );
        // Zero owner PID or start_ticks.
        assert!(
            ScreenAudioCaptureTarget::new(r#"{"m":"sys","v":1,"own":0,"ost":20}"#, "System")
                .is_none()
        );
        assert!(
            ScreenAudioCaptureTarget::new(r#"{"m":"sys","v":1,"own":10,"ost":0}"#, "System")
                .is_none()
        );
        // Unpaired root / rst.
        assert!(
            ScreenAudioCaptureTarget::new(
                r#"{"m":"sys","v":1,"own":10,"ost":20,"root":5}"#,
                "System"
            )
            .is_none()
        );
        assert!(
            ScreenAudioCaptureTarget::new(
                r#"{"m":"sys","v":1,"own":10,"ost":20,"rst":5}"#,
                "System"
            )
            .is_none()
        );
        // Unknown field denied.
        assert!(
            ScreenAudioCaptureTarget::new(
                r#"{"m":"sys","v":1,"own":10,"ost":20,"extra":1}"#,
                "System"
            )
            .is_none()
        );
        // Empty obj or label.
        assert!(
            ScreenAudioCaptureTarget::new(
                r#"{"m":"app","v":1,"obj":"  ","own":10,"ost":20}"#,
                "App"
            )
            .is_none()
        );
        assert!(
            ScreenAudioCaptureTarget::new(r#"{"m":"sys","v":1,"own":10,"ost":20}"#, "   ")
                .is_none()
        );
        // Empty tag rejected.
        assert!(
            ScreenAudioCaptureTarget::new(
                r#"{"m":"sys","v":1,"own":10,"ost":20,"tag":""}"#,
                "System"
            )
            .is_none()
        );
        // Oversized (> 512 bytes) payload rejected.
        let huge_obj = "a".repeat(520);
        let huge_json = format!(r#"{{"m":"app","v":1,"obj":"{huge_obj}","own":10,"ost":20}}"#);
        assert!(ScreenAudioCaptureTarget::new(huge_json, "App").is_none());
    }
}

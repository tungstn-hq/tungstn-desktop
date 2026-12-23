//! Native macOS screen-audio discovery, process-tree attribution, and format conversion.
//!
//! This crate isolates all Core Audio, AudioToolbox, AppKit (`NSWorkspace`), and `libproc`
//! FFI behind safe Rust abstractions. Pure-Rust target contracts, process-tree attribution
//! logic, and PCM conversion helpers compile cross-platform for deterministic testing.

pub mod capture;
pub mod converter;
#[cfg(target_os = "macos")]
pub(crate) mod ffi;
pub mod inventory;
pub mod process_tree;

pub use capture::ScreenAudioCaptureSession;
pub use inventory::MacosScreenAudioInventory;

use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::process_tree::ProcessIdentity;

/// Canonical screen-audio sample rate emitted to `tungstn-video-worker` (48 kHz).
pub const SCREEN_AUDIO_SAMPLE_RATE: u32 = 48_000;

/// Canonical screen-audio channel count emitted to `tungstn-video-worker` (stereo).
pub const SCREEN_AUDIO_CHANNELS: u32 = 2;

/// Canonical 10 ms screen-audio frame size in samples per channel (480 frames @ 48 kHz).
pub const SCREEN_AUDIO_FRAME_SAMPLES: u32 = SCREEN_AUDIO_SAMPLE_RATE / 100;

/// Canonical 10 ms screen-audio interleaved `i16` sample count (960 samples).
pub const SCREEN_AUDIO_INTERLEAVED_SAMPLES: usize =
    (SCREEN_AUDIO_FRAME_SAMPLES * SCREEN_AUDIO_CHANNELS) as usize;

/// User-facing unavailable reason returned on macOS versions prior to 14.2.
pub const UNSUPPORTED_MACOS_REASON: &str = "Source audio requires macOS 14.2 or later.";

/// Wire protocol upper bound for `WorkerScreenAudioTarget` object and label strings.
pub const MAX_TARGET_WIRE_BYTES: usize = 512;

/// Target serialized JSON budget for emitted root-identity descriptors.
pub const MAX_EMITTED_TARGET_JSON_BYTES: usize = 260;

const TARGET_SCHEMA_VERSION: u8 = 1;
const MIN_PROCESS_TAP_MACOS_VERSION: (u64, u64, u64) = (14, 2, 0);
const MACOS_26_VERSION: (u64, u64, u64) = (26, 0, 0);

/// Returns `true` iff `version >= minimum` under semantic `(major, minor, patch)` ordering.
pub const fn version_meets_minimum(version: (u64, u64, u64), minimum: (u64, u64, u64)) -> bool {
    if version.0 != minimum.0 {
        return version.0 > minimum.0;
    }
    if version.1 != minimum.1 {
        return version.1 > minimum.1;
    }
    version.2 >= minimum.2
}

/// Returns the running macOS `(major, minor, patch)` version via `NSProcessInfo`, or `None`
/// on non-macOS platforms.
pub fn macos_version() -> Option<(u64, u64, u64)> {
    #[cfg(target_os = "macos")]
    {
        Some(ffi::query_macos_version())
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

/// Returns `true` when running on macOS 14.2 or later (Core Audio Process Taps supported).
pub fn is_macos_14_2_or_later() -> bool {
    macos_version().is_some_and(|v| version_meets_minimum(v, MIN_PROCESS_TAP_MACOS_VERSION))
}

/// Returns `true` when running on macOS 26.0 or later.
pub fn is_macos_26_or_later() -> bool {
    macos_version().is_some_and(|v| version_meets_minimum(v, MACOS_26_VERSION))
}

/// Compact wire schema serialized into `WorkerScreenAudioTarget.target_object`.
///
/// Transient helper PID arrays are never serialized on the wire; only root process identities
/// and anti-PID-reuse start timestamps cross the worker protocol.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "m", deny_unknown_fields)]
enum TargetWirePayload {
    #[serde(rename = "app")]
    App {
        v: u8,
        pid: u32,
        st: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bid: Option<String>,
        own: u32,
        ost: u64,
    },
    #[serde(rename = "sys")]
    System {
        v: u8,
        own: u32,
        ost: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        root: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rst: Option<u64>,
        pkg: bool,
    },
}

/// Validated, strongly typed target identity parsed from a [`ScreenAudioCaptureTarget`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TargetIdentity {
    /// Capture a single application process tree (including descendants and Safari WebKit GPU).
    App {
        target: ProcessIdentity,
        bundle_id: Option<String>,
        owner: ProcessIdentity,
    },
    /// Capture global system playback excluding Tungstn's validated owner and optional Desktop root.
    System {
        owner: ProcessIdentity,
        root: Option<ProcessIdentity>,
        packaged: bool,
    },
}

impl TargetIdentity {
    /// Returns the room owner (`tungstn-node`) identity embedded in this target.
    pub const fn owner(&self) -> ProcessIdentity {
        match self {
            Self::App { owner, .. } | Self::System { owner, .. } => *owner,
        }
    }
}

/// Validated native macOS capture target crossing the worker protocol boundary.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScreenAudioCaptureTarget {
    object: String,
    label: String,
    identity: TargetIdentity,
}

impl ScreenAudioCaptureTarget {
    /// Validate and construct a target from its serialized wire descriptor and display label.
    pub fn new(object: impl Into<String>, label: impl Into<String>) -> Option<Self> {
        let object = object.into();
        let label = label.into();
        if object.is_empty()
            || object.len() > MAX_TARGET_WIRE_BYTES
            || label.trim().is_empty()
            || label.len() > MAX_TARGET_WIRE_BYTES
        {
            return None;
        }

        let payload: TargetWirePayload = serde_json::from_str(&object).ok()?;
        let identity = validate_payload(payload)?;
        Some(Self {
            object,
            label,
            identity,
        })
    }

    /// Build a validated application capture target, omitting an oversized bundle ID if needed to
    /// keep the serialized JSON within [`MAX_EMITTED_TARGET_JSON_BYTES`].
    pub(crate) fn from_app(
        target: ProcessIdentity,
        bundle_id: Option<String>,
        owner: ProcessIdentity,
        label: impl Into<String>,
    ) -> Option<Self> {
        let label = label.into();
        let normalized_bid = bundle_id
            .map(|b| b.trim().to_owned())
            .filter(|b| !b.is_empty());

        let mut payload = TargetWirePayload::App {
            v: TARGET_SCHEMA_VERSION,
            pid: target.pid,
            st: target.start_time_us,
            bid: normalized_bid,
            own: owner.pid,
            ost: owner.start_time_us,
        };
        let mut json = serde_json::to_string(&payload).ok()?;
        if json.len() > MAX_EMITTED_TARGET_JSON_BYTES {
            if let TargetWirePayload::App { bid, .. } = &mut payload {
                *bid = None;
            }
            json = serde_json::to_string(&payload).ok()?;
            if json.len() > MAX_EMITTED_TARGET_JSON_BYTES {
                return None;
            }
        }
        Self::new(json, label)
    }

    /// Build a validated system-output capture target guaranteed to fit within
    /// [`MAX_EMITTED_TARGET_JSON_BYTES`].
    pub(crate) fn from_system(
        owner: ProcessIdentity,
        root: Option<ProcessIdentity>,
        packaged: bool,
        label: impl Into<String>,
    ) -> Option<Self> {
        let (root_pid, root_start) = match root {
            Some(identity) => (Some(identity.pid), Some(identity.start_time_us)),
            None => (None, None),
        };
        let payload = TargetWirePayload::System {
            v: TARGET_SCHEMA_VERSION,
            own: owner.pid,
            ost: owner.start_time_us,
            root: root_pid,
            rst: root_start,
            pkg: packaged && root.is_some(),
        };
        let json = serde_json::to_string(&payload).ok()?;
        if json.len() > MAX_EMITTED_TARGET_JSON_BYTES {
            return None;
        }
        Self::new(json, label)
    }

    /// Returns the opaque serialized wire descriptor (`<= 512` bytes).
    pub fn target_object(&self) -> &str {
        &self.object
    }

    /// Returns the human-readable target label.
    pub fn label(&self) -> &str {
        &self.label
    }

    /// Returns the parsed, validated target identity for capture session setup.
    pub fn identity(&self) -> &TargetIdentity {
        &self.identity
    }
}

fn validate_payload(payload: TargetWirePayload) -> Option<TargetIdentity> {
    match payload {
        TargetWirePayload::App {
            v,
            pid,
            st,
            bid,
            own,
            ost,
        } => {
            if v != TARGET_SCHEMA_VERSION || pid == 0 || st == 0 || own == 0 || ost == 0 {
                return None;
            }
            if let Some(ref bundle_id) = bid
                && bundle_id.trim().is_empty()
            {
                return None;
            }
            Some(TargetIdentity::App {
                target: ProcessIdentity {
                    pid,
                    start_time_us: st,
                },
                bundle_id: bid,
                owner: ProcessIdentity {
                    pid: own,
                    start_time_us: ost,
                },
            })
        }
        TargetWirePayload::System {
            v,
            own,
            ost,
            root,
            rst,
            pkg,
        } => {
            if v != TARGET_SCHEMA_VERSION || own == 0 || ost == 0 {
                return None;
            }
            let validated_root = match (root, rst) {
                (None, None) => {
                    if pkg {
                        return None;
                    }
                    None
                }
                (Some(root_pid), Some(root_start)) if root_pid != 0 && root_start != 0 => {
                    Some(ProcessIdentity {
                        pid: root_pid,
                        start_time_us: root_start,
                    })
                }
                _ => return None,
            };
            Some(TargetIdentity::System {
                owner: ProcessIdentity {
                    pid: own,
                    start_time_us: ost,
                },
                root: validated_root,
                packaged: pkg,
            })
        }
    }
}

/// One 10 ms interleaved stereo 48 kHz `i16` PCM screen-audio frame paired with its monotonic
/// host-clock capture timestamp.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScreenAudioPcmFrame {
    sequence: u64,
    capture_timestamp_us: u64,
    samples: Box<[i16]>,
}

impl ScreenAudioPcmFrame {
    /// Construct a framed PCM packet with its monotonic sequence and capture timestamp (`µs`).
    pub fn new(sequence: u64, capture_timestamp_us: u64, samples: Box<[i16]>) -> Self {
        Self {
            sequence,
            capture_timestamp_us,
            samples,
        }
    }

    /// Monotonic frame sequence number.
    pub const fn sequence(&self) -> u64 {
        self.sequence
    }

    /// Capture timestamp in microseconds on the macOS host monotonic clock (`mach_absolute_time`).
    pub const fn capture_timestamp_us(&self) -> u64 {
        self.capture_timestamp_us
    }

    /// Interleaved stereo `i16` PCM samples.
    pub fn samples(&self) -> &[i16] {
        &self.samples
    }

    /// Canonical sample rate (`48_000` Hz).
    pub const fn sample_rate(&self) -> u32 {
        SCREEN_AUDIO_SAMPLE_RATE
    }

    /// Canonical channel count (`2`).
    pub const fn channels(&self) -> u32 {
        SCREEN_AUDIO_CHANNELS
    }

    /// Canonical frame size in samples per channel (`480`).
    pub const fn samples_per_channel(&self) -> u32 {
        SCREEN_AUDIO_FRAME_SAMPLES
    }

    /// Consume the frame into `(sequence, capture_timestamp_us, samples)`.
    pub fn into_parts(self) -> (u64, u64, Box<[i16]>) {
        (self.sequence, self.capture_timestamp_us, self.samples)
    }
}

/// Errors returned by macOS screen-audio discovery, conversion, and capture operations.
#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum ScreenAudioError {
    #[error("source audio requires macOS 14.2 or later")]
    Unsupported,
    #[error("the selected audio source or room owner exited; refresh the source list")]
    SourceExpired,
    #[error("capturing Tungstn's own process tree is not permitted")]
    OwnProcess,
    #[error("audio capture stopped because its clock or bounded queue lost continuity")]
    Discontinuity,
    #[error("audio capture activation timed out or was cancelled")]
    Timeout,
    #[error("macOS Core Audio failed: {0}")]
    Native(String),
    #[error("macOS audio format conversion failed: {0}")]
    Converter(String),
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_comparison_matches_macos_14_2_and_26_0_policies() {
        assert!(!version_meets_minimum((13, 6, 9), (14, 2, 0)));
        assert!(!version_meets_minimum((14, 1, 9), (14, 2, 0)));
        assert!(version_meets_minimum((14, 2, 0), (14, 2, 0)));
        assert!(version_meets_minimum((14, 2, 1), (14, 2, 0)));
        assert!(version_meets_minimum((15, 0, 0), (14, 2, 0)));
        assert!(version_meets_minimum((26, 4, 1), (14, 2, 0)));

        assert!(!version_meets_minimum((15, 9, 9), (26, 0, 0)));
        assert!(version_meets_minimum((26, 0, 0), (26, 0, 0)));
        assert!(version_meets_minimum((26, 4, 1), (26, 0, 0)));
    }

    #[test]
    fn target_schema_accepts_compact_app_and_system_json() {
        let app_json = r#"{"v":1,"m":"app","pid":18353,"st":1734271234567890,"bid":"com.hnc.Discord","own":74927,"ost":1734271000111222}"#;
        let app = ScreenAudioCaptureTarget::new(app_json, "Discord").expect("valid app target");
        assert_eq!(app.target_object(), app_json);
        assert_eq!(app.label(), "Discord");
        assert_eq!(
            app.identity(),
            &TargetIdentity::App {
                target: ProcessIdentity {
                    pid: 18353,
                    start_time_us: 1_734_271_234_567_890,
                },
                bundle_id: Some("com.hnc.Discord".to_owned()),
                owner: ProcessIdentity {
                    pid: 74927,
                    start_time_us: 1_734_271_000_111_222,
                },
            }
        );

        let app_no_bid = r#"{"v":1,"m":"app","pid":18353,"st":1734271234567890,"own":74927,"ost":1734271000111222}"#;
        let parsed = ScreenAudioCaptureTarget::new(app_no_bid, "Game").expect("app without bid");
        assert_eq!(
            parsed.identity(),
            &TargetIdentity::App {
                target: ProcessIdentity {
                    pid: 18353,
                    start_time_us: 1_734_271_234_567_890,
                },
                bundle_id: None,
                owner: ProcessIdentity {
                    pid: 74927,
                    start_time_us: 1_734_271_000_111_222,
                },
            }
        );

        let sys_json = r#"{"v":1,"m":"sys","own":74927,"ost":1734271000111222,"root":4092,"rst":1734270999000111,"pkg":false}"#;
        let sys = ScreenAudioCaptureTarget::new(sys_json, "System audio (excluding Tungstn)")
            .expect("valid system target");
        assert_eq!(
            sys.identity(),
            &TargetIdentity::System {
                owner: ProcessIdentity {
                    pid: 74927,
                    start_time_us: 1_734_271_000_111_222,
                },
                root: Some(ProcessIdentity {
                    pid: 4092,
                    start_time_us: 1_734_270_999_000_111,
                }),
                packaged: false,
            }
        );

        let sys_no_root = r#"{"v":1,"m":"sys","own":74927,"ost":1734271000111222,"root":null,"rst":null,"pkg":false}"#;
        assert!(ScreenAudioCaptureTarget::new(sys_no_root, "System").is_some());
    }

    #[test]
    fn target_schema_rejects_unknown_fields_and_invalid_invariants() {
        let valid_app = r#"{"v":1,"m":"app","pid":18353,"st":1734271234567890,"bid":"com.hnc.Discord","own":74927,"ost":1734271000111222}"#;
        let valid_sys = r#"{"v":1,"m":"sys","own":74927,"ost":1734271000111222,"root":4092,"rst":1734270999000111,"pkg":true}"#;

        // Unknown fields denied.
        assert!(
            ScreenAudioCaptureTarget::new(
                valid_app.replace("\"v\":1", "\"v\":1,\"extra\":1"),
                "Discord"
            )
            .is_none()
        );
        assert!(
            ScreenAudioCaptureTarget::new(
                valid_sys.replace("\"v\":1", "\"v\":1,\"pids\":[1,2]"),
                "System"
            )
            .is_none()
        );
        // Cross-variant fields denied.
        assert!(
            ScreenAudioCaptureTarget::new(
                valid_sys.replace("\"v\":1", "\"v\":1,\"pid\":42"),
                "System"
            )
            .is_none()
        );
        // Unsupported schema version.
        assert!(
            ScreenAudioCaptureTarget::new(valid_app.replace("\"v\":1", "\"v\":2"), "Discord")
                .is_none()
        );
        assert!(
            ScreenAudioCaptureTarget::new(valid_sys.replace("\"v\":1", "\"v\":0"), "System")
                .is_none()
        );
        // Zero PIDs or timestamps.
        assert!(
            ScreenAudioCaptureTarget::new(valid_app.replace("18353", "0"), "Discord").is_none()
        );
        assert!(
            ScreenAudioCaptureTarget::new(valid_app.replace("1734271234567890", "0"), "Discord")
                .is_none()
        );
        assert!(
            ScreenAudioCaptureTarget::new(valid_app.replace("74927", "0"), "Discord").is_none()
        );
        assert!(
            ScreenAudioCaptureTarget::new(valid_app.replace("1734271000111222", "0"), "Discord")
                .is_none()
        );
        // Empty bundle ID string rejected.
        assert!(
            ScreenAudioCaptureTarget::new(valid_app.replace("com.hnc.Discord", "   "), "Discord")
                .is_none()
        );
        // Unpaired root/rst or pkg=true without root rejected.
        assert!(
            ScreenAudioCaptureTarget::new(
                r#"{"v":1,"m":"sys","own":10,"ost":20,"root":30,"pkg":false}"#,
                "System"
            )
            .is_none()
        );
        assert!(
            ScreenAudioCaptureTarget::new(
                r#"{"v":1,"m":"sys","own":10,"ost":20,"rst":30,"pkg":false}"#,
                "System"
            )
            .is_none()
        );
        assert!(
            ScreenAudioCaptureTarget::new(
                r#"{"v":1,"m":"sys","own":10,"ost":20,"root":0,"rst":30,"pkg":false}"#,
                "System"
            )
            .is_none()
        );
        assert!(
            ScreenAudioCaptureTarget::new(
                r#"{"v":1,"m":"sys","own":10,"ost":20,"pkg":true}"#,
                "System"
            )
            .is_none()
        );
        // Label and wire length bounds.
        assert!(ScreenAudioCaptureTarget::new(valid_app, "   ").is_none());
        assert!(ScreenAudioCaptureTarget::new(valid_app, "a".repeat(513)).is_none());
        let oversized_bid = format!(
            r#"{{"v":1,"m":"app","pid":1,"st":2,"bid":"{}","own":3,"ost":4}}"#,
            "x".repeat(500)
        );
        assert!(oversized_bid.len() > MAX_TARGET_WIRE_BYTES);
        assert!(ScreenAudioCaptureTarget::new(oversized_bid, "App").is_none());
    }

    #[test]
    fn emitted_targets_stay_within_260_byte_budget() {
        let owner = ProcessIdentity {
            pid: u32::MAX,
            start_time_us: u64::MAX,
        };
        let root = ProcessIdentity {
            pid: u32::MAX - 1,
            start_time_us: u64::MAX - 1,
        };
        let sys = ScreenAudioCaptureTarget::from_system(owner, Some(root), true, "System")
            .expect("system target");
        assert!(sys.target_object().len() <= MAX_EMITTED_TARGET_JSON_BYTES);

        let app_long_bid = ScreenAudioCaptureTarget::from_app(
            root,
            Some("com.example.".to_owned() + &"a".repeat(300)),
            owner,
            "Long App",
        )
        .expect("app target drops oversized bid to stay compact");
        assert!(app_long_bid.target_object().len() <= MAX_EMITTED_TARGET_JSON_BYTES);
        assert!(matches!(
            app_long_bid.identity(),
            TargetIdentity::App {
                bundle_id: None,
                ..
            }
        ));
    }

    #[test]
    fn pcm_frame_preserves_sequence_timestamp_and_samples() {
        let samples = vec![100i16; SCREEN_AUDIO_INTERLEAVED_SAMPLES].into_boxed_slice();
        let frame = ScreenAudioPcmFrame::new(42, 987_654_321, samples);
        assert_eq!(frame.sequence(), 42);
        assert_eq!(frame.capture_timestamp_us(), 987_654_321);
        assert_eq!(frame.samples().len(), SCREEN_AUDIO_INTERLEAVED_SAMPLES);
        assert_eq!(frame.sample_rate(), SCREEN_AUDIO_SAMPLE_RATE);
        assert_eq!(frame.channels(), SCREEN_AUDIO_CHANNELS);
        assert_eq!(frame.samples_per_channel(), SCREEN_AUDIO_FRAME_SAMPLES);
        let (seq, ts, raw) = frame.into_parts();
        assert_eq!(seq, 42);
        assert_eq!(ts, 987_654_321);
        assert_eq!(raw.len(), SCREEN_AUDIO_INTERLEAVED_SAMPLES);
    }
}

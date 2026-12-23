//! Versioned worker control records. Encoded bytes and output objects travel as sealed FDs.
//! This contract contains no LiveKit identity, access token, or encryption material.
use serde::{Deserialize, Serialize};

use crate::linux::Frame;

pub const VERSION: u16 = 2;
pub const MAX_INPUT_BYTES: u64 = 8 * 1024 * 1024;
pub const MAX_PENDING_INPUTS: usize = 16;
pub const MAX_PENDING_BYTES: u64 = 32 * 1024 * 1024;

/// Cumulative counters for one worker generation. Hardware status comes from AVFrames,
/// never from successful device initialization or from a later GPU upload.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Diagnostics {
    pub hardware_decoded: Option<bool>,
    pub waiting_for_keyframe: bool,
    pub inputs: u64,
    pub decoded: u64,
    pub outputs: u64,
    pub dropped: u64,
    pub decode_failures: u64,
    pub export_failures: u64,
    pub preparation_failures: u64,
    pub live_leases: u64,
    pub live_bytes: u64,
    /// Exported object FDs retained by the worker's AVFrames (CPU memfds are owned by
    /// the recipient). This is not the decoder process's total FD count.
    pub live_fds: u64,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub version: u16,
    pub nonce: [u8; 16],
    pub generation: u64,
    pub request_id: u64,
    pub operation: Operation,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
pub enum Operation {
    Configure {
        codec: String,
        backend: String,
        device: String,
        cpu_output: bool,
        upload_device: Option<String>,
    },
    /// Presentation-only worker for frames decoded by the SDK. None keeps the CPU route
    /// available for headless contract tests without opening a hardware device.
    ConfigureUpload {
        device: Option<String>,
    },
    Upload {
        frame: Box<Frame>,
    },
    Input {
        size: u64,
        rtp_timestamp: u32,
        keyframe: bool,
    },
    Flush,
    Reset,
    SetCpuOutput,
    Release {
        token: u64,
    },
    Close,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Response {
    pub version: u16,
    pub nonce: [u8; 16],
    pub generation: u64,
    pub request_id: u64,
    pub event: Event,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
pub enum Event {
    Diagnostics {
        stats: Diagnostics,
    },
    Configured {
        backend: String,
    },
    Accepted,
    Output {
        input_id: u64,
        rtp_timestamp: u32,
        hardware_decoded: bool,
        frame: Frame,
    },
    Dropped {
        input_id: u64,
    },
    Error {
        message: String,
        needs_keyframe: bool,
    },
    Flushed,
    Reset,
}

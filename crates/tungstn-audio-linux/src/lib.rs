//! Native Linux screen-audio discovery and PipeWire capture.
//!
//! This crate uses the normal user PipeWire graph, independently from the portal-restricted
//! video remote. Only opaque, generation-bound candidates cross into portable media state.

#![cfg(target_os = "linux")]

mod capture;
mod graph;
mod inventory;
mod mix;
mod procfs;
mod stream_processor;
mod target;

pub use capture::{
    SCREEN_AUDIO_CHANNELS, SCREEN_AUDIO_FRAME_SAMPLES, SCREEN_AUDIO_SAMPLE_RATE,
    ScreenAudioCaptureError, ScreenAudioCaptureSession, ScreenAudioPcmFrame,
};
pub use inventory::{PipeWireScreenAudioInventory, SYSTEM_AUDIO_LABEL, ScreenAudioInventoryError};
pub use target::ScreenAudioCaptureTarget;

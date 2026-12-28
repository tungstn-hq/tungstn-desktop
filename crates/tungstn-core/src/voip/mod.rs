//! VoIP subsystem: session management, LiveKit room voice, and MatrixRTC calls.
//!
//! Room and direct calls are backed by LiveKit media sessions and MatrixRTC signaling
//! (MSC3401/MSC3417/MSC4140).
//!
//! # Architecture
//!
//! ```text
//! VoipManager          — session registry; handles exclusive-session rule
//!   └── RoomVoiceSession — one active LiveKit room connection
//!         ├── LiveKit Room — WebRTC peer connection via livekit crate
//!         ├── microphone capture (cpal) → NativeAudioSource → LocalAudioTrack
//!         └── heartbeat task (MSC4140 delayed events)
//! ```

mod connection_stats;
pub mod e2ee;
mod focus;
mod join_handshake;
mod jwt;
mod key_transport;
mod livekit_audio;
mod livekit_e2ee;
pub mod livekit_media;
mod livekit_network;
mod livekit_room_state;
mod livekit_screen_audio;
mod livekit_soundboard_compat;
#[cfg(target_os = "windows")]
mod local_preview_windows;
pub mod manager;
mod media_ipc;
pub mod media_session;
mod member_state;
mod membership;
pub(crate) mod participants;
mod remote_encoded_video;
mod remote_key_rings;
mod remote_video;
#[cfg(target_os = "linux")]
mod remote_video_decoder;
#[cfg(target_os = "windows")]
mod remote_video_decoder_windows;
#[cfg(any(target_os = "linux", target_os = "windows"))]
mod remote_video_diagnostics;
#[cfg(target_os = "linux")]
mod remote_video_linux;
#[cfg(target_os = "macos")]
mod remote_video_presentation;
#[cfg(target_os = "macos")]
mod remote_video_software_surface;
#[cfg(target_os = "macos")]
mod remote_video_surface_preparation;
#[cfg(any(target_os = "linux", target_os = "windows"))]
mod remote_video_telemetry;
#[cfg(target_os = "windows")]
mod remote_video_windows;
pub mod room_session;
mod screen_share;
pub mod signaling;
pub(crate) mod soundboard_transport;
mod video_stats;
pub mod video_worker;

/// Compatibility exports for VoIP wire types.
pub mod types {
    pub use tungstn_ipc_types::{
        DirectCallEligibility, IceCandidate, RtcCallIntent, VoipE2eeAuthority, VoipE2eeStatus,
        VoipFocusResolution, VoipFocusSource, VoipJoinResult,
    };
}

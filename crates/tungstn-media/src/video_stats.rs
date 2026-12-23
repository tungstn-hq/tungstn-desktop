//! Portable, SDK-free video transport statistics.

/// Which side of the native LiveKit transport produced a video sample.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VideoStreamDirection {
    Incoming,
    Outgoing,
}

/// State of the application-requested receiver jitter-buffer floor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JitterBufferMinimumDelayState {
    NotConfigured,
    Deferred,
    Requested,
    Unavailable,
}

/// One cumulative video transport sample.
///
/// Time values use integer microseconds so this contract remains deterministic and does not
/// expose LiveKit/libwebrtc types outside the native media boundary.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VideoStreamStats {
    pub direction: VideoStreamDirection,
    pub sampled_at_ms: u64,
    pub mime_type: Box<str>,
    pub payload_type: Option<u32>,
    pub receiver_id: Option<Box<str>>,
    pub mid: Option<Box<str>>,
    pub ssrc: Option<u32>,
    pub implementation: Option<Box<str>>,
    pub power_efficient: Option<bool>,
    pub frame_width: u32,
    pub frame_height: u32,
    pub frames_per_second_millihertz: u32,
    pub bytes: u64,
    pub packets: u64,
    pub packets_lost: Option<i64>,
    pub frames_received: Option<u64>,
    pub frames_decoded: Option<u64>,
    pub frames_rendered: Option<u64>,
    pub frames_dropped: Option<u64>,
    pub frames_sent: Option<u64>,
    pub frames_encoded: Option<u64>,
    pub key_frames: u64,
    pub qp_sum: u64,
    pub jitter_micros: Option<u64>,
    pub jitter_buffer_delay_micros: Option<u64>,
    pub jitter_buffer_target_delay_micros: Option<u64>,
    pub jitter_buffer_minimum_delay_micros: Option<u64>,
    pub jitter_buffer_emitted_count: Option<u64>,
    pub configured_jitter_buffer_minimum_delay_micros: Option<u64>,
    pub jitter_buffer_minimum_delay_state: JitterBufferMinimumDelayState,
    pub total_inter_frame_delay_micros: Option<u64>,
    pub total_decode_time_micros: Option<u64>,
    pub packets_discarded: Option<u64>,
    pub retransmitted_packets_received: Option<u64>,
    pub nack_count: u64,
    pub fir_count: u64,
    pub pli_count: u64,
    pub target_bitrate_bps: Option<u64>,
    pub round_trip_time_micros: Option<u64>,
    pub fraction_lost_ppm: Option<u32>,
    pub available_incoming_bitrate_bps: Option<u64>,
    pub candidate_pair_id: Option<Box<str>>,
    pub local_candidate_id: Option<Box<str>>,
    pub remote_candidate_id: Option<Box<str>>,
    pub quality_limitation_reason: Option<Box<str>>,
    pub native_receive: Option<Box<VideoReceiveDiagnostics>>,
    pub scalability_mode: Option<Box<str>>,
}

/// Point-in-time native receive diagnostics; counters belong to this receiver generation.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct VideoDecoderDiagnostics {
    pub id: String,
    pub backend: Option<String>,
    pub device: Option<String>,
    pub hardware_decoding: Option<bool>,
    pub fallback_reason: Option<String>,
    pub waiting_for_keyframe: bool,
    pub failed: bool,
    pub restarts: u64,
    pub inputs: u64,
    pub decoded: u64,
    pub outputs: u64,
    pub dropped: u64,
    pub decode_failures: u64,
    pub export_failures: u64,
    pub preparation_failures: u64,
    pub live_leases: u64,
    pub live_fds: u64,
    pub live_bytes: u64,
}

/// Point-in-time native receive diagnostics; counters belong to this receiver generation.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct VideoPresentationDiagnostics {
    pub preparation_path: Option<String>,
    pub import_device: Option<String>,
    pub failure: Option<String>,
    pub arrivals: u64,
    pub submitted: u64,
    pub dropped: u64,
    pub preparation_failures: u64,
    pub import_failures: u64,
    pub transport_failures: u64,
    pub live_leases: u64,
    pub live_fds: u64,
    pub live_bytes: u64,
}

/// Point-in-time native receive diagnostics; counters belong to this receiver generation.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct VideoReceiveDiagnostics {
    pub decoder: Option<VideoDecoderDiagnostics>,
    pub presentation: VideoPresentationDiagnostics,
}

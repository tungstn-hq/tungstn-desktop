//! Versioned, bounded protocol between Tungstn's stable room process and video worker.
//!
//! The protocol carries low-rate control, native capability snapshots, health, encoded video
//! access units, and bounded 10 ms screen-audio PCM blocks. It has no raw video frame, GPU handle,
//! LiveKit credential, or E2EE-key representation.

mod codec;
mod message;

pub use codec::{PROTOCOL_VERSION, RoomWorkerCodec, WorkerRoomCodec, WorkerWireError};
pub use message::{
    CaptureCursorMode, CaptureEncoderInfo, CaptureId, CaptureMemoryPath, CaptureMetrics,
    CapturePipelineMetrics, CaptureSourceTypes, CaptureStatus, MAX_ENCODED_ACCESS_UNIT_BYTES,
    MAX_SCREEN_AUDIO_CANDIDATES, RoomCommand, RoomCommandEnvelope, SCREEN_AUDIO_CHANNELS,
    SCREEN_AUDIO_INTERLEAVED_SAMPLES, SCREEN_AUDIO_SAMPLE_RATE, SCREEN_AUDIO_SAMPLES_PER_CHANNEL,
    ScreenAudioCaptureStatus, ScreenShareRequest, VideoCodecSet, WorkerContractError, WorkerEvent,
    WorkerEventEnvelope, WorkerFaultCode, WorkerGeneration, WorkerMediaCapabilities,
    WorkerScreenAudioInventory, WorkerScreenAudioTarget, WorkerScreenCaptureBackend,
};

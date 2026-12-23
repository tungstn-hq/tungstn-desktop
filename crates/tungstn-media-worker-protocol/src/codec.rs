use std::{
    io,
    num::{NonZeroU32, NonZeroU64},
};

use bytes::{Buf, BufMut, Bytes, BytesMut};
use thiserror::Error;
use tokio_util::codec::{Decoder, Encoder};
use tungstn_media::{
    CodecConfigEpoch, EncodedAccessUnit, EncodedFrameType, MediaContractError, MediaTimestamp,
    ScreenAudioCandidate, ScreenAudioContractError, ScreenAudioSourceId, ScreenAudioSourceKind,
    ScreenShareMacosMetrics, ScreenShareSource, ScreenShareStageTiming, VideoAccelerationKind,
    VideoCodec, VideoResolution,
};

use crate::message::{
    CaptureCursorMode, CaptureEncoderInfo, CaptureId, CaptureMemoryPath, CaptureMetrics,
    CapturePipelineMetrics, CaptureSourceTypes, CaptureStatus, MAX_ENCODED_ACCESS_UNIT_BYTES,
    MAX_SCREEN_AUDIO_CANDIDATES, RoomCommand, RoomCommandEnvelope,
    SCREEN_AUDIO_INTERLEAVED_SAMPLES, ScreenAudioCaptureStatus, ScreenShareRequest, VideoCodecSet,
    WorkerContractError, WorkerEvent, WorkerEventEnvelope, WorkerFaultCode, WorkerGeneration,
    WorkerMediaCapabilities, WorkerScreenAudioInventory, WorkerScreenAudioTarget,
    WorkerScreenCaptureBackend,
};

const MAGIC: [u8; 4] = *b"TGVW";
pub const PROTOCOL_VERSION: u16 = 11;
const HEADER_BYTES: usize = 20;
const ACCESS_UNIT_METADATA_BYTES: usize = 32;
const MAX_SCREEN_AUDIO_STRING_BYTES: usize = 512;
const MAX_SCREEN_AUDIO_INVENTORY_BYTES: usize = 512 * 1024;
const SCREEN_AUDIO_FRAME_HEADER_BYTES: usize = 24;
const SCREEN_AUDIO_FRAME_BYTES: usize =
    SCREEN_AUDIO_INTERLEAVED_SAMPLES * std::mem::size_of::<i16>();

const ROOM_HELLO: u16 = 1;
const ROOM_START_SCREEN_SHARE: u16 = 2;
const ROOM_STOP_SCREEN_SHARE: u16 = 3;
const ROOM_REQUEST_KEYFRAME: u16 = 4;
const ROOM_SET_RATE: u16 = 5;
const ROOM_PING: u16 = 6;
const ROOM_SHUTDOWN: u16 = 7;
const ROOM_DISCOVER_SCREEN_AUDIO: u16 = 8;
const ROOM_START_SCREEN_AUDIO: u16 = 9;
const ROOM_STOP_SCREEN_AUDIO: u16 = 10;
const ROOM_PROBE_MEDIA_CAPABILITIES: u16 = 11;

const WORKER_READY: u16 = 0x8001;
const WORKER_CAPTURE_STATUS: u16 = 0x8002;
const WORKER_ENCODED_ACCESS_UNIT: u16 = 0x8003;
const WORKER_PONG: u16 = 0x8004;
const WORKER_FAULT: u16 = 0x8005;
const WORKER_STOPPED: u16 = 0x8006;
const WORKER_CAPTURE_METRICS: u16 = 0x8007;
const WORKER_SCREEN_AUDIO_INVENTORY: u16 = 0x8008;
const WORKER_SCREEN_AUDIO_STATUS: u16 = 0x8009;
const WORKER_SCREEN_AUDIO_FRAME: u16 = 0x800a;
const WORKER_MEDIA_CAPABILITIES: u16 = 0x800b;
const WORKER_CAPTURE_ENCODER: u16 = 0x800c;

/// Room-process endpoint: encodes room commands and accepts only worker events.
#[derive(Clone, Copy, Debug, Default)]
pub struct RoomWorkerCodec;

/// Worker endpoint: encodes worker events and accepts only room commands.
#[derive(Clone, Copy, Debug, Default)]
pub struct WorkerRoomCodec;

impl Encoder<RoomCommandEnvelope> for RoomWorkerCodec {
    type Error = WorkerWireError;

    fn encode(
        &mut self,
        item: RoomCommandEnvelope,
        destination: &mut BytesMut,
    ) -> Result<(), Self::Error> {
        encode_room_command(item, destination)
    }
}

impl Decoder for RoomWorkerCodec {
    type Item = WorkerEventEnvelope;
    type Error = WorkerWireError;

    fn decode(&mut self, source: &mut BytesMut) -> Result<Option<Self::Item>, Self::Error> {
        decode_frame(source, worker_payload_limit, decode_worker_event)
    }
}

impl Encoder<WorkerEventEnvelope> for WorkerRoomCodec {
    type Error = WorkerWireError;

    fn encode(
        &mut self,
        item: WorkerEventEnvelope,
        destination: &mut BytesMut,
    ) -> Result<(), Self::Error> {
        encode_worker_event(item, destination)
    }
}

impl Decoder for WorkerRoomCodec {
    type Item = RoomCommandEnvelope;
    type Error = WorkerWireError;

    fn decode(&mut self, source: &mut BytesMut) -> Result<Option<Self::Item>, Self::Error> {
        decode_frame(source, room_payload_limit, decode_room_command)
    }
}

fn encode_room_command(
    envelope: RoomCommandEnvelope,
    destination: &mut BytesMut,
) -> Result<(), WorkerWireError> {
    let generation = envelope.generation();
    let mut payload = BytesMut::with_capacity(32);
    let kind = match envelope.into_command() {
        RoomCommand::Hello {
            heartbeat_interval_ms,
        } => {
            RoomCommand::hello(heartbeat_interval_ms)?;
            payload.put_u32(heartbeat_interval_ms);
            ROOM_HELLO
        }
        RoomCommand::StartScreenShare(request) => {
            encode_screen_share_request(request, &mut payload);
            ROOM_START_SCREEN_SHARE
        }
        RoomCommand::StopScreenShare { capture_id } => {
            payload.put_u64(capture_id.get());
            ROOM_STOP_SCREEN_SHARE
        }
        RoomCommand::RequestKeyframe { capture_id } => {
            payload.put_u64(capture_id.get());
            ROOM_REQUEST_KEYFRAME
        }
        RoomCommand::SetRate {
            capture_id,
            target_bitrate_bps,
            target_framerate_millihertz,
        } => {
            RoomCommand::set_rate(capture_id, target_bitrate_bps, target_framerate_millihertz)?;
            payload.put_u64(capture_id.get());
            payload.put_u64(target_bitrate_bps);
            payload.put_u32(target_framerate_millihertz);
            ROOM_SET_RATE
        }
        RoomCommand::DiscoverScreenAudio {
            inventory_generation,
        } => {
            if inventory_generation == 0 {
                return Err(WorkerContractError::ZeroScreenAudioInventoryGeneration.into());
            }
            payload.put_u64(inventory_generation);
            ROOM_DISCOVER_SCREEN_AUDIO
        }
        RoomCommand::StartScreenAudio { capture_id, target } => {
            payload.put_u64(capture_id.get());
            encode_screen_audio_target(&target, &mut payload)?;
            ROOM_START_SCREEN_AUDIO
        }
        RoomCommand::StopScreenAudio { capture_id } => {
            payload.put_u64(capture_id.get());
            ROOM_STOP_SCREEN_AUDIO
        }
        RoomCommand::ProbeMediaCapabilities { probe_generation } => {
            if probe_generation == 0 {
                return Err(WorkerContractError::ZeroMediaCapabilityProbeGeneration.into());
            }
            payload.put_u64(probe_generation);
            ROOM_PROBE_MEDIA_CAPABILITIES
        }
        RoomCommand::Ping { nonce } => {
            payload.put_u64(nonce);
            ROOM_PING
        }
        RoomCommand::Shutdown => ROOM_SHUTDOWN,
    };
    encode_frame(kind, generation, &payload, room_payload_limit, destination)
}

fn encode_worker_event(
    envelope: WorkerEventEnvelope,
    destination: &mut BytesMut,
) -> Result<(), WorkerWireError> {
    let generation = envelope.generation();
    let mut payload = BytesMut::new();
    let kind = match envelope.into_event() {
        WorkerEvent::Ready {
            max_encoded_access_unit_bytes,
        } => {
            if max_encoded_access_unit_bytes == 0
                || max_encoded_access_unit_bytes as usize > MAX_ENCODED_ACCESS_UNIT_BYTES
            {
                return Err(WorkerWireError::InvalidField {
                    field: "max_encoded_access_unit_bytes",
                    value: u64::from(max_encoded_access_unit_bytes),
                });
            }
            payload.put_u32(max_encoded_access_unit_bytes);
            WORKER_READY
        }
        WorkerEvent::CaptureStatus { capture_id, status } => {
            payload.put_u64(capture_id.get());
            payload.put_u8(encode_capture_status(status));
            WORKER_CAPTURE_STATUS
        }
        WorkerEvent::CaptureEncoder {
            capture_id,
            encoder,
        } => {
            payload.put_u64(capture_id.get());
            payload.put_u8(encode_video_codec(encoder.codec()));
            payload.put_u8(match encoder.acceleration() {
                VideoAccelerationKind::Hardware => 1,
                VideoAccelerationKind::Software => 2,
            });
            encode_string(encoder.implementation_id(), &mut payload)?;
            WORKER_CAPTURE_ENCODER
        }
        WorkerEvent::CaptureMetrics {
            capture_id,
            metrics,
        } => {
            payload.put_u64(capture_id.get());
            payload.put_u8(encode_capture_memory_path(metrics.memory_path()));
            payload.put_u8(0);
            payload.put_u16(0);
            payload.put_u32(metrics.resolution().width());
            payload.put_u32(metrics.resolution().height());
            payload.put_u32(metrics.actual_fps_millihertz());
            payload.put_u64(metrics.encoded_frames());
            payload.put_u64(metrics.dropped_frames());
            let pipeline = metrics.pipeline();
            payload.put_u64(pipeline.capture_arrivals());
            payload.put_u64(pipeline.admission_skips());
            payload.put_u64(pipeline.ring_full_drops());
            payload.put_u64(pipeline.surface_starvation_drops());
            payload.put_u64(pipeline.conversions_submitted());
            payload.put_u64(pipeline.conversions_completed());
            payload.put_u64(pipeline.frames_forwarded());
            payload.put_u64(pipeline.vpp_fallbacks());
            payload.put_u64(pipeline.cadence_frames_received());
            payload.put_u64(pipeline.cadence_buffer_overflow_drops());
            payload.put_u64(pipeline.cadence_buffer_depth());
            payload.put_u64(pipeline.cadence_rebuffer_events());
            payload.put_u64(pipeline.cadence_ticks());
            payload.put_u64(pipeline.cadence_scheduler_missed_ticks());
            payload.put_u64(pipeline.ticks_without_frame());
            payload.put_u64(pipeline.static_suppression_ticks());
            payload.put_u64(pipeline.frames_submitted());
            payload.put_u64(pipeline.encode_submit_total_us());
            payload.put_u64(pipeline.encode_submit_max_us());
            payload.put_u64(pipeline.encoder_poll_total_us());
            payload.put_u64(pipeline.encoder_poll_max_us());
            payload.put_u64(pipeline.deadline_lateness_max_us());
            payload.put_u64(pipeline.outputs_ready());
            payload.put_u64(pipeline.outputs_delivered());
            payload.put_u64(pipeline.delivery_drops());
            encode_macos_metrics(metrics.macos(), &mut payload);
            WORKER_CAPTURE_METRICS
        }
        WorkerEvent::EncodedAccessUnit {
            capture_id,
            access_unit,
        } => {
            encode_access_unit(capture_id, access_unit, &mut payload)?;
            WORKER_ENCODED_ACCESS_UNIT
        }
        WorkerEvent::ScreenAudioInventory(inventory) => {
            encode_screen_audio_inventory(inventory, &mut payload)?;
            WORKER_SCREEN_AUDIO_INVENTORY
        }
        WorkerEvent::ScreenAudioStatus { capture_id, status } => {
            payload.put_u64(capture_id.get());
            payload.put_u8(encode_screen_audio_status(status));
            WORKER_SCREEN_AUDIO_STATUS
        }
        WorkerEvent::ScreenAudioFrame {
            capture_id,
            sequence,
            capture_timestamp_us,
            samples,
        } => {
            if sequence == 0 {
                return Err(WorkerWireError::InvalidField {
                    field: "screen-audio frame sequence",
                    value: sequence,
                });
            }
            if samples.len() != SCREEN_AUDIO_INTERLEAVED_SAMPLES {
                return Err(WorkerWireError::InvalidField {
                    field: "screen-audio sample count",
                    value: samples.len() as u64,
                });
            }
            payload.reserve(SCREEN_AUDIO_FRAME_HEADER_BYTES + SCREEN_AUDIO_FRAME_BYTES);
            payload.put_u64(capture_id.get());
            payload.put_u64(sequence);
            payload.put_u64(capture_timestamp_us);
            for sample in samples {
                payload.put_i16(sample);
            }
            WORKER_SCREEN_AUDIO_FRAME
        }
        WorkerEvent::MediaCapabilities {
            probe_generation,
            capabilities,
        } => {
            if probe_generation == 0 {
                return Err(WorkerContractError::ZeroMediaCapabilityProbeGeneration.into());
            }
            payload.put_u64(probe_generation);
            encode_media_capabilities(capabilities, &mut payload);
            WORKER_MEDIA_CAPABILITIES
        }
        WorkerEvent::Pong { nonce } => {
            payload.put_u64(nonce);
            WORKER_PONG
        }
        WorkerEvent::Fault { capture_id, code } => {
            payload.put_u8(u8::from(capture_id.is_some()));
            payload.put_u8(encode_fault_code(code));
            payload.put_u16(0);
            payload.put_u64(capture_id.map_or(0, CaptureId::get));
            WORKER_FAULT
        }
        WorkerEvent::Stopped => WORKER_STOPPED,
    };
    encode_frame(
        kind,
        generation,
        &payload,
        worker_payload_limit,
        destination,
    )
}

fn encode_screen_share_request(request: ScreenShareRequest, payload: &mut BytesMut) {
    payload.put_u64(request.capture_id().get());
    payload.put_u8(request.source_types().bits());
    payload.put_u8(encode_cursor_mode(request.cursor_mode()));
    payload.put_u8(encode_video_codec(request.codec()));
    payload.put_u8(0);
    payload.put_u32(request.max_resolution().width());
    payload.put_u32(request.max_resolution().height());
    payload.put_u16(request.max_fps());
    payload.put_u16(0);
    payload.put_u64(request.target_bitrate_bps());
    match request.source() {
        ScreenShareSource::SystemPicker => {
            payload.put_u8(0);
            payload.put_u32(0);
            payload.put_u32(0);
        }
        ScreenShareSource::Display { display_id } => {
            payload.put_u8(1);
            payload.put_u32(display_id.get());
            payload.put_u32(0);
        }
        ScreenShareSource::Window {
            window_id,
            owner_pid,
        } => {
            payload.put_u8(2);
            payload.put_u32(window_id.get());
            payload.put_u32(owner_pid.get());
        }
        ScreenShareSource::WindowsDisplay {
            monitor,
            device_name_hash,
        } => {
            payload.put_u8(3);
            payload.put_u64(monitor.get());
            payload.put_u64(device_name_hash);
        }
        ScreenShareSource::WindowsWindow {
            window,
            owner_pid,
            process_started,
        } => {
            payload.put_u8(4);
            payload.put_u64(window.get());
            payload.put_u32(owner_pid.get());
            payload.put_u64(process_started.get());
        }
    }
}

fn encode_macos_metrics(metrics: Option<ScreenShareMacosMetrics>, payload: &mut BytesMut) {
    let Some(metrics) = metrics else {
        payload.put_u8(0);
        return;
    };
    payload.put_u8(1);
    for value in [
        metrics.elapsed_us,
        metrics.complete_frames,
        metrics.idle_frames,
        metrics.blank_frames,
        metrics.suspended_frames,
        metrics.started_frames,
        metrics.stopped_frames,
        metrics.other_frames,
        metrics.missing_image_frames,
        metrics.encoder_pending_frames,
    ] {
        payload.put_u64(value);
    }
    payload.put_u32(metrics.applied_fps_millihertz);
    payload.put_u32(metrics.capture_queue_depth);
    payload.put_u64(metrics.unavailable_display_time_frames);
    for timing in [
        metrics.source_interval,
        metrics.callback_interval,
        metrics.display_to_callback,
        metrics.capture_lock_wait,
        metrics.capture_callback,
        metrics.surface_transfer,
        metrics.encode_submit,
        metrics.encode_completion,
    ] {
        payload.put_u64(timing.samples);
        payload.put_u64(timing.total_us);
        payload.put_u64(timing.max_us);
        payload.put_u64(timing.over_budget);
    }
}

fn decode_macos_metrics(
    reader: &mut PayloadReader,
) -> Result<Option<ScreenShareMacosMetrics>, WorkerWireError> {
    match reader.u8()? {
        0 => Ok(None),
        1 => Ok(Some(ScreenShareMacosMetrics {
            elapsed_us: reader.u64()?,
            complete_frames: reader.u64()?,
            idle_frames: reader.u64()?,
            blank_frames: reader.u64()?,
            suspended_frames: reader.u64()?,
            started_frames: reader.u64()?,
            stopped_frames: reader.u64()?,
            other_frames: reader.u64()?,
            missing_image_frames: reader.u64()?,
            encoder_pending_frames: reader.u64()?,
            applied_fps_millihertz: reader.u32()?,
            capture_queue_depth: reader.u32()?,
            unavailable_display_time_frames: reader.u64()?,
            source_interval: decode_stage_timing(reader)?,
            callback_interval: decode_stage_timing(reader)?,
            display_to_callback: decode_stage_timing(reader)?,
            capture_lock_wait: decode_stage_timing(reader)?,
            capture_callback: decode_stage_timing(reader)?,
            surface_transfer: decode_stage_timing(reader)?,
            encode_submit: decode_stage_timing(reader)?,
            encode_completion: decode_stage_timing(reader)?,
        })),
        value => Err(WorkerWireError::InvalidField {
            field: "macOS capture metrics presence",
            value: u64::from(value),
        }),
    }
}

fn decode_stage_timing(
    reader: &mut PayloadReader,
) -> Result<ScreenShareStageTiming, WorkerWireError> {
    Ok(ScreenShareStageTiming {
        samples: reader.u64()?,
        total_us: reader.u64()?,
        max_us: reader.u64()?,
        over_budget: reader.u64()?,
    })
}

fn encode_screen_audio_inventory(
    inventory: WorkerScreenAudioInventory,
    payload: &mut BytesMut,
) -> Result<(), WorkerWireError> {
    let (generation, candidates, targets) = inventory.into_parts();
    payload.put_u64(generation);
    payload.put_u16(candidates.len() as u16);
    for candidate in candidates {
        encode_screen_audio_candidate(&candidate, payload)?;
    }
    payload.put_u16(targets.len() as u16);
    for target in targets {
        encode_screen_audio_target(&target, payload)?;
    }
    Ok(())
}

fn encode_media_capabilities(capabilities: WorkerMediaCapabilities, payload: &mut BytesMut) {
    payload.put_u8(encode_capture_backend(capabilities.backend()));
    payload.put_u8(
        capabilities
            .source_types()
            .map_or(0, CaptureSourceTypes::bits),
    );
    payload.put_u8(u8::from(capabilities.e2ee_supported()));
    payload.put_u8(0);
    payload.put_u32(capabilities.portal_interface_version().unwrap_or(0));
    payload.put_u8(capabilities.detected_hardware_codecs().bits());
    payload.put_u8(capabilities.publishable_hardware_codecs().bits());
    payload.put_u8(capabilities.publishable_software_codecs().bits());
    payload.put_u8(0);
}

fn encode_screen_audio_candidate(
    candidate: &ScreenAudioCandidate,
    payload: &mut BytesMut,
) -> Result<(), WorkerWireError> {
    encode_string(candidate.id().as_str(), payload)?;
    payload.put_u8(encode_screen_audio_kind(candidate.kind()));
    encode_string(candidate.label(), payload)?;
    encode_optional_string(candidate.detail(), payload)?;
    payload.put_u8(u8::from(candidate.suggested()));
    encode_optional_string(candidate.suggestion_reason(), payload)?;
    payload.put_u8(u8::from(candidate.available()));
    encode_optional_string(candidate.unavailable_reason(), payload)
}

fn encode_screen_audio_target(
    target: &WorkerScreenAudioTarget,
    payload: &mut BytesMut,
) -> Result<(), WorkerWireError> {
    encode_string(target.source_id().as_str(), payload)?;
    encode_string(target.target_object(), payload)?;
    encode_string(target.label(), payload)
}

fn encode_optional_string(
    value: Option<&str>,
    payload: &mut BytesMut,
) -> Result<(), WorkerWireError> {
    payload.put_u8(u8::from(value.is_some()));
    if let Some(value) = value {
        encode_string(value, payload)?;
    }
    Ok(())
}

fn encode_string(value: &str, payload: &mut BytesMut) -> Result<(), WorkerWireError> {
    let length = u16::try_from(value.len()).map_err(|_| WorkerWireError::StringTooLong)?;
    if value.len() > MAX_SCREEN_AUDIO_STRING_BYTES {
        return Err(WorkerWireError::StringTooLong);
    }
    payload.put_u16(length);
    payload.extend_from_slice(value.as_bytes());
    Ok(())
}

fn encode_access_unit(
    capture_id: CaptureId,
    access_unit: EncodedAccessUnit,
    payload: &mut BytesMut,
) -> Result<(), WorkerWireError> {
    let encoded = access_unit.payload();
    if encoded.len() > MAX_ENCODED_ACCESS_UNIT_BYTES {
        return Err(WorkerWireError::OversizedPayload {
            kind: WORKER_ENCODED_ACCESS_UNIT,
            length: encoded.len() + ACCESS_UNIT_METADATA_BYTES,
            maximum: MAX_ENCODED_ACCESS_UNIT_BYTES + ACCESS_UNIT_METADATA_BYTES,
        });
    }
    payload.reserve(ACCESS_UNIT_METADATA_BYTES + encoded.len());
    payload.put_u64(capture_id.get());
    payload.put_u8(encode_video_codec(access_unit.codec()));
    payload.put_u8(encode_frame_type(access_unit.frame_type()));
    payload.put_u16(0);
    payload.put_u32(access_unit.resolution().width());
    payload.put_u32(access_unit.resolution().height());
    payload.put_u64(access_unit.timestamp().as_micros());
    payload.put_u32(access_unit.codec_config_epoch().get());
    payload.extend_from_slice(encoded);
    Ok(())
}

fn encode_frame(
    kind: u16,
    generation: WorkerGeneration,
    payload: &[u8],
    payload_limit: fn(u16) -> Option<usize>,
    destination: &mut BytesMut,
) -> Result<(), WorkerWireError> {
    let maximum = payload_limit(kind).ok_or(WorkerWireError::UnexpectedMessageKind(kind))?;
    if payload.len() > maximum {
        return Err(WorkerWireError::OversizedPayload {
            kind,
            length: payload.len(),
            maximum,
        });
    }
    let payload_length =
        u32::try_from(payload.len()).map_err(|_| WorkerWireError::OversizedPayload {
            kind,
            length: payload.len(),
            maximum,
        })?;
    destination.reserve(HEADER_BYTES + payload.len());
    destination.extend_from_slice(&MAGIC);
    destination.put_u16(PROTOCOL_VERSION);
    destination.put_u16(kind);
    destination.put_u64(generation.get());
    destination.put_u32(payload_length);
    destination.extend_from_slice(payload);
    Ok(())
}

fn decode_frame<T>(
    source: &mut BytesMut,
    payload_limit: fn(u16) -> Option<usize>,
    decode_payload: fn(u16, WorkerGeneration, Bytes) -> Result<T, WorkerWireError>,
) -> Result<Option<T>, WorkerWireError> {
    if source.len() < HEADER_BYTES {
        return Ok(None);
    }
    if source[..4] != MAGIC {
        return Err(WorkerWireError::InvalidMagic);
    }
    let version = u16::from_be_bytes([source[4], source[5]]);
    if version != PROTOCOL_VERSION {
        return Err(WorkerWireError::UnsupportedVersion(version));
    }
    let kind = u16::from_be_bytes([source[6], source[7]]);
    let maximum = payload_limit(kind).ok_or(WorkerWireError::UnexpectedMessageKind(kind))?;
    let generation = WorkerGeneration::new(u64::from_be_bytes(
        source[8..16]
            .try_into()
            .expect("fixed generation header slice"),
    ))?;
    let payload_length = u32::from_be_bytes(
        source[16..20]
            .try_into()
            .expect("fixed payload-length header slice"),
    ) as usize;
    if payload_length > maximum {
        return Err(WorkerWireError::OversizedPayload {
            kind,
            length: payload_length,
            maximum,
        });
    }
    let frame_length =
        HEADER_BYTES
            .checked_add(payload_length)
            .ok_or(WorkerWireError::OversizedPayload {
                kind,
                length: payload_length,
                maximum,
            })?;
    if source.len() < frame_length {
        return Ok(None);
    }

    let mut frame = source.split_to(frame_length);
    frame.advance(HEADER_BYTES);
    decode_payload(kind, generation, frame.freeze()).map(Some)
}

fn decode_room_command(
    kind: u16,
    generation: WorkerGeneration,
    payload: Bytes,
) -> Result<RoomCommandEnvelope, WorkerWireError> {
    let mut reader = PayloadReader::new(kind, payload);
    let command = match kind {
        ROOM_HELLO => RoomCommand::hello(reader.u32()?)?,
        ROOM_START_SCREEN_SHARE => RoomCommand::StartScreenShare(decode_screen_share(&mut reader)?),
        ROOM_STOP_SCREEN_SHARE => RoomCommand::StopScreenShare {
            capture_id: CaptureId::new(reader.u64()?)?,
        },
        ROOM_REQUEST_KEYFRAME => RoomCommand::RequestKeyframe {
            capture_id: CaptureId::new(reader.u64()?)?,
        },
        ROOM_SET_RATE => {
            RoomCommand::set_rate(CaptureId::new(reader.u64()?)?, reader.u64()?, reader.u32()?)?
        }
        ROOM_DISCOVER_SCREEN_AUDIO => {
            let inventory_generation = reader.u64()?;
            if inventory_generation == 0 {
                return Err(WorkerContractError::ZeroScreenAudioInventoryGeneration.into());
            }
            RoomCommand::DiscoverScreenAudio {
                inventory_generation,
            }
        }
        ROOM_START_SCREEN_AUDIO => RoomCommand::StartScreenAudio {
            capture_id: CaptureId::new(reader.u64()?)?,
            target: decode_screen_audio_target(&mut reader)?,
        },
        ROOM_STOP_SCREEN_AUDIO => RoomCommand::StopScreenAudio {
            capture_id: CaptureId::new(reader.u64()?)?,
        },
        ROOM_PROBE_MEDIA_CAPABILITIES => {
            let probe_generation = reader.u64()?;
            if probe_generation == 0 {
                return Err(WorkerContractError::ZeroMediaCapabilityProbeGeneration.into());
            }
            RoomCommand::ProbeMediaCapabilities { probe_generation }
        }
        ROOM_PING => RoomCommand::Ping {
            nonce: reader.u64()?,
        },
        ROOM_SHUTDOWN => RoomCommand::Shutdown,
        _ => return Err(WorkerWireError::UnexpectedMessageKind(kind)),
    };
    reader.finish()?;
    Ok(RoomCommandEnvelope::new(generation, command))
}

fn decode_worker_event(
    kind: u16,
    generation: WorkerGeneration,
    payload: Bytes,
) -> Result<WorkerEventEnvelope, WorkerWireError> {
    let mut reader = PayloadReader::new(kind, payload);
    let event = match kind {
        WORKER_READY => {
            let maximum = reader.u32()?;
            if maximum == 0 || maximum as usize > MAX_ENCODED_ACCESS_UNIT_BYTES {
                return Err(WorkerWireError::InvalidField {
                    field: "max_encoded_access_unit_bytes",
                    value: u64::from(maximum),
                });
            }
            WorkerEvent::Ready {
                max_encoded_access_unit_bytes: maximum,
            }
        }
        WORKER_CAPTURE_STATUS => WorkerEvent::CaptureStatus {
            capture_id: CaptureId::new(reader.u64()?)?,
            status: decode_capture_status(reader.u8()?)?,
        },
        WORKER_CAPTURE_ENCODER => {
            let capture_id = CaptureId::new(reader.u64()?)?;
            let codec = decode_video_codec(reader.u8()?)?;
            let acceleration = match reader.u8()? {
                1 => VideoAccelerationKind::Hardware,
                2 => VideoAccelerationKind::Software,
                value => {
                    return Err(WorkerWireError::InvalidField {
                        field: "encoder acceleration",
                        value: u64::from(value),
                    });
                }
            };
            WorkerEvent::CaptureEncoder {
                capture_id,
                encoder: CaptureEncoderInfo::new(reader.string()?, codec, acceleration)?,
            }
        }
        WORKER_CAPTURE_METRICS => {
            let capture_id = CaptureId::new(reader.u64()?)?;
            let memory_path = decode_capture_memory_path(reader.u8()?)?;
            require_zero("capture metrics reserved byte", reader.u8()?)?;
            require_zero("capture metrics reserved word", reader.u16()?)?;
            let resolution = VideoResolution::new(reader.u32()?, reader.u32()?)?;
            WorkerEvent::CaptureMetrics {
                capture_id,
                metrics: CaptureMetrics::new(
                    memory_path,
                    resolution,
                    reader.u32()?,
                    reader.u64()?,
                    reader.u64()?,
                    CapturePipelineMetrics::new(
                        reader.u64()?,
                        reader.u64()?,
                        reader.u64()?,
                        reader.u64()?,
                        reader.u64()?,
                        reader.u64()?,
                        reader.u64()?,
                        reader.u64()?,
                        reader.u64()?,
                        reader.u64()?,
                        reader.u64()?,
                        reader.u64()?,
                        reader.u64()?,
                        reader.u64()?,
                        reader.u64()?,
                        reader.u64()?,
                        reader.u64()?,
                        reader.u64()?,
                        reader.u64()?,
                        reader.u64()?,
                        reader.u64()?,
                        reader.u64()?,
                        reader.u64()?,
                        reader.u64()?,
                        reader.u64()?,
                    ),
                )
                .with_macos(decode_macos_metrics(&mut reader)?)
                .into(),
            }
        }
        WORKER_ENCODED_ACCESS_UNIT => return decode_access_unit(generation, reader),
        WORKER_SCREEN_AUDIO_INVENTORY => {
            WorkerEvent::ScreenAudioInventory(decode_screen_audio_inventory(&mut reader)?)
        }
        WORKER_SCREEN_AUDIO_STATUS => WorkerEvent::ScreenAudioStatus {
            capture_id: CaptureId::new(reader.u64()?)?,
            status: decode_screen_audio_status(reader.u8()?)?,
        },
        WORKER_SCREEN_AUDIO_FRAME => {
            let capture_id = CaptureId::new(reader.u64()?)?;
            let sequence = reader.u64()?;
            if sequence == 0 {
                return Err(WorkerWireError::InvalidField {
                    field: "screen-audio frame sequence",
                    value: sequence,
                });
            }
            let capture_timestamp_us = reader.u64()?;
            let mut samples = Vec::with_capacity(SCREEN_AUDIO_INTERLEAVED_SAMPLES);
            for _ in 0..SCREEN_AUDIO_INTERLEAVED_SAMPLES {
                samples.push(reader.i16()?);
            }
            WorkerEvent::ScreenAudioFrame {
                capture_id,
                sequence,
                capture_timestamp_us,
                samples: samples.into_boxed_slice(),
            }
        }
        WORKER_MEDIA_CAPABILITIES => {
            let probe_generation = reader.u64()?;
            if probe_generation == 0 {
                return Err(WorkerContractError::ZeroMediaCapabilityProbeGeneration.into());
            }
            WorkerEvent::MediaCapabilities {
                probe_generation,
                capabilities: decode_media_capabilities(&mut reader)?,
            }
        }
        WORKER_PONG => WorkerEvent::Pong {
            nonce: reader.u64()?,
        },
        WORKER_FAULT => {
            let has_capture_id = reader.u8()?;
            let code = decode_fault_code(reader.u8()?)?;
            require_zero("fault reserved", reader.u16()?)?;
            let raw_capture_id = reader.u64()?;
            let capture_id = match has_capture_id {
                0 if raw_capture_id == 0 => None,
                1 => Some(CaptureId::new(raw_capture_id)?),
                value => {
                    return Err(WorkerWireError::InvalidField {
                        field: "fault capture presence",
                        value: u64::from(value),
                    });
                }
            };
            WorkerEvent::Fault { capture_id, code }
        }
        WORKER_STOPPED => WorkerEvent::Stopped,
        _ => return Err(WorkerWireError::UnexpectedMessageKind(kind)),
    };
    reader.finish()?;
    Ok(WorkerEventEnvelope::new(generation, event))
}

fn decode_screen_share(reader: &mut PayloadReader) -> Result<ScreenShareRequest, WorkerWireError> {
    let capture_id = CaptureId::new(reader.u64()?)?;
    let source_types = CaptureSourceTypes::from_bits(reader.u8()?)?;
    let cursor_mode = decode_cursor_mode(reader.u8()?)?;
    let codec = decode_video_codec(reader.u8()?)?;
    require_zero("screen-share reserved byte", reader.u8()?)?;
    let resolution = VideoResolution::new(reader.u32()?, reader.u32()?)?;
    let max_fps = reader.u16()?;
    require_zero("screen-share reserved word", reader.u16()?)?;
    let request = ScreenShareRequest::new(
        capture_id,
        source_types,
        cursor_mode,
        codec,
        resolution,
        max_fps,
        reader.u64()?,
    )?;
    let kind = reader.u8()?;
    if kind == 3 {
        let monitor =
            NonZeroU64::new(reader.u64()?).ok_or(WorkerContractError::InvalidSelectedSource)?;
        let device_name_hash = reader.u64()?;
        return request
            .with_source(ScreenShareSource::WindowsDisplay {
                monitor,
                device_name_hash,
            })
            .map_err(Into::into);
    }
    if kind == 4 {
        let window =
            NonZeroU64::new(reader.u64()?).ok_or(WorkerContractError::InvalidSelectedSource)?;
        let owner_pid =
            NonZeroU32::new(reader.u32()?).ok_or(WorkerContractError::InvalidSelectedSource)?;
        let process_started =
            NonZeroU64::new(reader.u64()?).ok_or(WorkerContractError::InvalidSelectedSource)?;
        return request
            .with_source(ScreenShareSource::WindowsWindow {
                window,
                owner_pid,
                process_started,
            })
            .map_err(Into::into);
    }
    let id = reader.u32()?;
    let pid = reader.u32()?;
    let source = match (kind, NonZeroU32::new(id), NonZeroU32::new(pid)) {
        (0, None, None) => ScreenShareSource::SystemPicker,
        (1, Some(display_id), None) => ScreenShareSource::Display { display_id },
        (2, Some(window_id), Some(owner_pid)) => ScreenShareSource::Window {
            window_id,
            owner_pid,
        },
        _ => return Err(WorkerContractError::InvalidSelectedSource.into()),
    };
    request.with_source(source).map_err(Into::into)
}

fn decode_screen_audio_inventory(
    reader: &mut PayloadReader,
) -> Result<WorkerScreenAudioInventory, WorkerWireError> {
    let generation = reader.u64()?;
    let candidate_count = usize::from(reader.u16()?);
    if candidate_count > MAX_SCREEN_AUDIO_CANDIDATES {
        return Err(WorkerContractError::TooManyScreenAudioCandidates.into());
    }
    let mut candidates = Vec::with_capacity(candidate_count);
    for _ in 0..candidate_count {
        candidates.push(decode_screen_audio_candidate(reader)?);
    }
    let target_count = usize::from(reader.u16()?);
    if target_count > MAX_SCREEN_AUDIO_CANDIDATES {
        return Err(WorkerContractError::TooManyScreenAudioCandidates.into());
    }
    let mut targets = Vec::with_capacity(target_count);
    for _ in 0..target_count {
        targets.push(decode_screen_audio_target(reader)?);
    }
    WorkerScreenAudioInventory::new(generation, candidates, targets).map_err(Into::into)
}

fn decode_media_capabilities(
    reader: &mut PayloadReader,
) -> Result<WorkerMediaCapabilities, WorkerWireError> {
    let backend = decode_capture_backend(reader.u8()?)?;
    let source_bits = reader.u8()?;
    let source_types = if source_bits == 0 {
        None
    } else {
        Some(CaptureSourceTypes::from_bits(source_bits)?)
    };
    let e2ee_supported = reader.boolean("media capability E2EE support")?;
    require_zero("media capability reserved byte", reader.u8()?)?;
    let portal_interface_version = match reader.u32()? {
        0 => None,
        version => Some(version),
    };
    let detected_hardware_codecs = VideoCodecSet::from_bits(reader.u8()?)?;
    let publishable_hardware_codecs = VideoCodecSet::from_bits(reader.u8()?)?;
    let publishable_software_codecs = VideoCodecSet::from_bits(reader.u8()?)?;
    require_zero("media capability reserved tail", reader.u8()?)?;
    WorkerMediaCapabilities::new(
        backend,
        portal_interface_version,
        source_types,
        detected_hardware_codecs,
        publishable_hardware_codecs,
        publishable_software_codecs,
        e2ee_supported,
    )
    .map_err(Into::into)
}

fn decode_screen_audio_candidate(
    reader: &mut PayloadReader,
) -> Result<ScreenAudioCandidate, WorkerWireError> {
    let id = ScreenAudioSourceId::new(reader.string()?)?;
    let kind = decode_screen_audio_kind(reader.u8()?)?;
    let label = reader.string()?;
    let detail = reader.optional_string()?;
    let suggested = reader.boolean("screen-audio suggested")?;
    let suggestion_reason = reader.optional_string()?;
    let available = reader.boolean("screen-audio available")?;
    let unavailable_reason = reader.optional_string()?;
    let mut candidate = ScreenAudioCandidate::new(id, kind, label)?.with_detail(detail);
    if suggested {
        let reason = suggestion_reason.ok_or(WorkerWireError::InvalidStringState(
            "screen-audio suggestion reason",
        ))?;
        candidate = candidate.with_suggestion(reason);
    } else if suggestion_reason.is_some() {
        return Err(WorkerWireError::InvalidStringState(
            "screen-audio suggestion reason",
        ));
    }
    if !available {
        let reason = unavailable_reason.ok_or(WorkerWireError::InvalidStringState(
            "screen-audio unavailable reason",
        ))?;
        candidate = candidate.unavailable(reason);
    } else if unavailable_reason.is_some() {
        return Err(WorkerWireError::InvalidStringState(
            "screen-audio unavailable reason",
        ));
    }
    Ok(candidate)
}

fn decode_screen_audio_target(
    reader: &mut PayloadReader,
) -> Result<WorkerScreenAudioTarget, WorkerWireError> {
    WorkerScreenAudioTarget::new(
        ScreenAudioSourceId::new(reader.string()?)?,
        reader.string()?,
        reader.string()?,
    )
    .map_err(Into::into)
}

fn decode_access_unit(
    generation: WorkerGeneration,
    mut reader: PayloadReader,
) -> Result<WorkerEventEnvelope, WorkerWireError> {
    let capture_id = CaptureId::new(reader.u64()?)?;
    let codec = decode_video_codec(reader.u8()?)?;
    let frame_type = decode_frame_type(reader.u8()?)?;
    require_zero("access-unit reserved word", reader.u16()?)?;
    let resolution = VideoResolution::new(reader.u32()?, reader.u32()?)?;
    let timestamp = MediaTimestamp::from_micros(reader.u64()?);
    let codec_config_epoch = CodecConfigEpoch::new(reader.u32()?);
    let payload = reader.into_remaining();
    if payload.len() > MAX_ENCODED_ACCESS_UNIT_BYTES {
        return Err(WorkerWireError::OversizedPayload {
            kind: WORKER_ENCODED_ACCESS_UNIT,
            length: payload.len() + ACCESS_UNIT_METADATA_BYTES,
            maximum: MAX_ENCODED_ACCESS_UNIT_BYTES + ACCESS_UNIT_METADATA_BYTES,
        });
    }
    let access_unit = EncodedAccessUnit::new(
        codec,
        payload,
        timestamp,
        frame_type,
        resolution,
        codec_config_epoch,
    )?;
    Ok(WorkerEventEnvelope::new(
        generation,
        WorkerEvent::EncodedAccessUnit {
            capture_id,
            access_unit,
        },
    ))
}

fn room_payload_limit(kind: u16) -> Option<usize> {
    match kind {
        ROOM_HELLO => Some(4),
        ROOM_START_SCREEN_SHARE => Some(53),
        ROOM_STOP_SCREEN_SHARE | ROOM_REQUEST_KEYFRAME | ROOM_PING => Some(8),
        ROOM_SET_RATE => Some(20),
        ROOM_DISCOVER_SCREEN_AUDIO => Some(8),
        ROOM_START_SCREEN_AUDIO => Some(8 + (3 * (2 + MAX_SCREEN_AUDIO_STRING_BYTES))),
        ROOM_STOP_SCREEN_AUDIO => Some(8),
        ROOM_PROBE_MEDIA_CAPABILITIES => Some(8),
        ROOM_SHUTDOWN => Some(0),
        _ => None,
    }
}

fn worker_payload_limit(kind: u16) -> Option<usize> {
    match kind {
        WORKER_READY => Some(4),
        WORKER_CAPTURE_STATUS => Some(9),
        WORKER_ENCODED_ACCESS_UNIT => {
            Some(ACCESS_UNIT_METADATA_BYTES + MAX_ENCODED_ACCESS_UNIT_BYTES)
        }
        WORKER_PONG => Some(8),
        WORKER_FAULT => Some(12),
        WORKER_STOPPED => Some(0),
        // Existing 240-byte metrics + optional tag + 10 u64 counters + u32 rate + 4 timings.
        WORKER_CAPTURE_METRICS => Some(593),
        WORKER_SCREEN_AUDIO_INVENTORY => Some(MAX_SCREEN_AUDIO_INVENTORY_BYTES),
        WORKER_SCREEN_AUDIO_STATUS => Some(9),
        WORKER_SCREEN_AUDIO_FRAME => {
            Some(SCREEN_AUDIO_FRAME_HEADER_BYTES + SCREEN_AUDIO_FRAME_BYTES)
        }
        WORKER_MEDIA_CAPABILITIES => Some(20),
        WORKER_CAPTURE_ENCODER => Some(268),
        _ => None,
    }
}

const fn encode_capture_memory_path(path: CaptureMemoryPath) -> u8 {
    match path {
        CaptureMemoryPath::DmaBuf => 1,
        CaptureMemoryPath::Cpu => 2,
        CaptureMemoryPath::IoSurface => 3,
        CaptureMemoryPath::D3D11 => 4,
    }
}

fn decode_capture_memory_path(value: u8) -> Result<CaptureMemoryPath, WorkerWireError> {
    match value {
        1 => Ok(CaptureMemoryPath::DmaBuf),
        2 => Ok(CaptureMemoryPath::Cpu),
        3 => Ok(CaptureMemoryPath::IoSurface),
        4 => Ok(CaptureMemoryPath::D3D11),
        value => Err(WorkerWireError::InvalidField {
            field: "capture memory path",
            value: u64::from(value),
        }),
    }
}

const fn encode_capture_backend(backend: WorkerScreenCaptureBackend) -> u8 {
    match backend {
        WorkerScreenCaptureBackend::LinuxPortalPipeWire => 1,
        WorkerScreenCaptureBackend::MacScreenCaptureKit => 2,
        WorkerScreenCaptureBackend::WindowsGraphicsCapture => 3,
        WorkerScreenCaptureBackend::Unsupported => 4,
    }
}

fn decode_capture_backend(value: u8) -> Result<WorkerScreenCaptureBackend, WorkerWireError> {
    match value {
        1 => Ok(WorkerScreenCaptureBackend::LinuxPortalPipeWire),
        2 => Ok(WorkerScreenCaptureBackend::MacScreenCaptureKit),
        3 => Ok(WorkerScreenCaptureBackend::WindowsGraphicsCapture),
        4 => Ok(WorkerScreenCaptureBackend::Unsupported),
        value => Err(WorkerWireError::InvalidField {
            field: "screen capture backend",
            value: u64::from(value),
        }),
    }
}

struct PayloadReader {
    kind: u16,
    payload: Bytes,
}

impl PayloadReader {
    fn new(kind: u16, payload: Bytes) -> Self {
        Self { kind, payload }
    }

    fn u8(&mut self) -> Result<u8, WorkerWireError> {
        self.require(1)?;
        Ok(self.payload.get_u8())
    }

    fn u16(&mut self) -> Result<u16, WorkerWireError> {
        self.require(2)?;
        Ok(self.payload.get_u16())
    }

    fn u32(&mut self) -> Result<u32, WorkerWireError> {
        self.require(4)?;
        Ok(self.payload.get_u32())
    }

    fn u64(&mut self) -> Result<u64, WorkerWireError> {
        self.require(8)?;
        Ok(self.payload.get_u64())
    }

    fn i16(&mut self) -> Result<i16, WorkerWireError> {
        self.require(2)?;
        Ok(self.payload.get_i16())
    }

    fn string(&mut self) -> Result<Box<str>, WorkerWireError> {
        let length = usize::from(self.u16()?);
        if length > MAX_SCREEN_AUDIO_STRING_BYTES {
            return Err(WorkerWireError::StringTooLong);
        }
        self.require(length)?;
        let value = self.payload.copy_to_bytes(length);
        std::str::from_utf8(&value)
            .map(Into::into)
            .map_err(|_| WorkerWireError::InvalidUtf8)
    }

    fn optional_string(&mut self) -> Result<Option<Box<str>>, WorkerWireError> {
        match self.u8()? {
            0 => Ok(None),
            1 => self.string().map(Some),
            value => Err(WorkerWireError::InvalidField {
                field: "optional string presence",
                value: u64::from(value),
            }),
        }
    }

    fn boolean(&mut self, field: &'static str) -> Result<bool, WorkerWireError> {
        match self.u8()? {
            0 => Ok(false),
            1 => Ok(true),
            value => Err(WorkerWireError::InvalidField {
                field,
                value: u64::from(value),
            }),
        }
    }

    fn require(&self, length: usize) -> Result<(), WorkerWireError> {
        if self.payload.remaining() < length {
            return Err(WorkerWireError::TruncatedPayload { kind: self.kind });
        }
        Ok(())
    }

    fn finish(self) -> Result<(), WorkerWireError> {
        if self.payload.has_remaining() {
            return Err(WorkerWireError::TrailingPayload {
                kind: self.kind,
                remaining: self.payload.remaining(),
            });
        }
        Ok(())
    }

    fn into_remaining(self) -> Bytes {
        self.payload
    }
}

fn require_zero(field: &'static str, value: impl Into<u64>) -> Result<(), WorkerWireError> {
    let value = value.into();
    if value != 0 {
        return Err(WorkerWireError::InvalidField { field, value });
    }
    Ok(())
}

fn encode_video_codec(codec: VideoCodec) -> u8 {
    match codec {
        VideoCodec::H264 => 1,
        VideoCodec::H265 => 2,
        VideoCodec::Vp8 => 3,
        VideoCodec::Vp9 => 4,
        VideoCodec::Av1 => 5,
    }
}

fn decode_video_codec(value: u8) -> Result<VideoCodec, WorkerWireError> {
    match value {
        1 => Ok(VideoCodec::H264),
        2 => Ok(VideoCodec::H265),
        3 => Ok(VideoCodec::Vp8),
        4 => Ok(VideoCodec::Vp9),
        5 => Ok(VideoCodec::Av1),
        value => Err(WorkerWireError::InvalidField {
            field: "video codec",
            value: u64::from(value),
        }),
    }
}

fn encode_frame_type(frame_type: EncodedFrameType) -> u8 {
    match frame_type {
        EncodedFrameType::Key => 1,
        EncodedFrameType::Delta => 2,
    }
}

fn decode_frame_type(value: u8) -> Result<EncodedFrameType, WorkerWireError> {
    match value {
        1 => Ok(EncodedFrameType::Key),
        2 => Ok(EncodedFrameType::Delta),
        value => Err(WorkerWireError::InvalidField {
            field: "encoded frame type",
            value: u64::from(value),
        }),
    }
}

fn encode_cursor_mode(mode: CaptureCursorMode) -> u8 {
    match mode {
        CaptureCursorMode::Hidden => 1,
        CaptureCursorMode::Embedded => 2,
        CaptureCursorMode::Metadata => 3,
    }
}

fn decode_cursor_mode(value: u8) -> Result<CaptureCursorMode, WorkerWireError> {
    match value {
        1 => Ok(CaptureCursorMode::Hidden),
        2 => Ok(CaptureCursorMode::Embedded),
        3 => Ok(CaptureCursorMode::Metadata),
        value => Err(WorkerWireError::InvalidField {
            field: "capture cursor mode",
            value: u64::from(value),
        }),
    }
}

fn encode_capture_status(status: CaptureStatus) -> u8 {
    match status {
        CaptureStatus::Selecting => 1,
        CaptureStatus::Starting => 2,
        CaptureStatus::Capturing => 3,
        CaptureStatus::Stopping => 4,
        CaptureStatus::Stopped => 5,
        CaptureStatus::SourceEnded => 6,
    }
}

fn decode_capture_status(value: u8) -> Result<CaptureStatus, WorkerWireError> {
    match value {
        1 => Ok(CaptureStatus::Selecting),
        2 => Ok(CaptureStatus::Starting),
        3 => Ok(CaptureStatus::Capturing),
        4 => Ok(CaptureStatus::Stopping),
        5 => Ok(CaptureStatus::Stopped),
        6 => Ok(CaptureStatus::SourceEnded),
        value => Err(WorkerWireError::InvalidField {
            field: "capture status",
            value: u64::from(value),
        }),
    }
}

const fn encode_screen_audio_kind(kind: ScreenAudioSourceKind) -> u8 {
    match kind {
        ScreenAudioSourceKind::Application => 1,
        ScreenAudioSourceKind::SystemOutput => 2,
    }
}

fn decode_screen_audio_kind(value: u8) -> Result<ScreenAudioSourceKind, WorkerWireError> {
    match value {
        1 => Ok(ScreenAudioSourceKind::Application),
        2 => Ok(ScreenAudioSourceKind::SystemOutput),
        value => Err(WorkerWireError::InvalidField {
            field: "screen-audio source kind",
            value: u64::from(value),
        }),
    }
}

const fn encode_screen_audio_status(status: ScreenAudioCaptureStatus) -> u8 {
    match status {
        ScreenAudioCaptureStatus::Starting => 1,
        ScreenAudioCaptureStatus::Capturing => 2,
        ScreenAudioCaptureStatus::Stopping => 3,
        ScreenAudioCaptureStatus::Stopped => 4,
    }
}

fn decode_screen_audio_status(value: u8) -> Result<ScreenAudioCaptureStatus, WorkerWireError> {
    match value {
        1 => Ok(ScreenAudioCaptureStatus::Starting),
        2 => Ok(ScreenAudioCaptureStatus::Capturing),
        3 => Ok(ScreenAudioCaptureStatus::Stopping),
        4 => Ok(ScreenAudioCaptureStatus::Stopped),
        value => Err(WorkerWireError::InvalidField {
            field: "screen-audio capture status",
            value: u64::from(value),
        }),
    }
}

fn encode_fault_code(code: WorkerFaultCode) -> u8 {
    match code {
        WorkerFaultCode::CaptureAlreadyActive => 1,
        WorkerFaultCode::CaptureIdMismatch => 2,
        WorkerFaultCode::UnsupportedPlatform => 3,
        WorkerFaultCode::PortalUnavailable => 4,
        WorkerFaultCode::PermissionDenied => 5,
        WorkerFaultCode::SelectionCancelled => 6,
        WorkerFaultCode::SourceEnded => 7,
        WorkerFaultCode::CaptureFailed => 8,
        WorkerFaultCode::EncoderUnavailable => 9,
        WorkerFaultCode::ScreenAudioCaptureFailed => 10,
        WorkerFaultCode::Internal => 11,
    }
}

fn decode_fault_code(value: u8) -> Result<WorkerFaultCode, WorkerWireError> {
    match value {
        1 => Ok(WorkerFaultCode::CaptureAlreadyActive),
        2 => Ok(WorkerFaultCode::CaptureIdMismatch),
        3 => Ok(WorkerFaultCode::UnsupportedPlatform),
        4 => Ok(WorkerFaultCode::PortalUnavailable),
        5 => Ok(WorkerFaultCode::PermissionDenied),
        6 => Ok(WorkerFaultCode::SelectionCancelled),
        7 => Ok(WorkerFaultCode::SourceEnded),
        8 => Ok(WorkerFaultCode::CaptureFailed),
        9 => Ok(WorkerFaultCode::EncoderUnavailable),
        10 => Ok(WorkerFaultCode::ScreenAudioCaptureFailed),
        11 => Ok(WorkerFaultCode::Internal),
        value => Err(WorkerWireError::InvalidField {
            field: "worker fault code",
            value: u64::from(value),
        }),
    }
}

#[derive(Debug, Error)]
pub enum WorkerWireError {
    #[error("worker protocol I/O failed: {0}")]
    Io(#[from] io::Error),
    #[error("worker frame has invalid magic")]
    InvalidMagic,
    #[error("worker protocol version {0} is unsupported")]
    UnsupportedVersion(u16),
    #[error("message kind {0:#06x} is invalid for this endpoint")]
    UnexpectedMessageKind(u16),
    #[error("message kind {kind:#06x} has payload {length} bytes, maximum {maximum}")]
    OversizedPayload {
        kind: u16,
        length: usize,
        maximum: usize,
    },
    #[error("message kind {kind:#06x} has a truncated payload")]
    TruncatedPayload { kind: u16 },
    #[error("message kind {kind:#06x} has {remaining} trailing payload bytes")]
    TrailingPayload { kind: u16, remaining: usize },
    #[error("worker protocol field {field} has invalid value {value}")]
    InvalidField { field: &'static str, value: u64 },
    #[error("worker protocol screen-audio string exceeds its maximum length")]
    StringTooLong,
    #[error("worker protocol string is not valid UTF-8")]
    InvalidUtf8,
    #[error("worker protocol field {0} has inconsistent optional-string state")]
    InvalidStringState(&'static str),
    #[error(transparent)]
    Contract(#[from] WorkerContractError),
    #[error(transparent)]
    Media(#[from] MediaContractError),
    #[error(transparent)]
    ScreenAudio(#[from] ScreenAudioContractError),
}

#[cfg(test)]
mod tests {
    use bytes::{BufMut, Bytes, BytesMut};
    use tokio_util::codec::{Decoder, Encoder};
    use tungstn_media::{
        CodecConfigEpoch, EncodedAccessUnit, EncodedFrameType, MediaTimestamp,
        ScreenAudioCandidate, ScreenAudioSourceId, ScreenAudioSourceKind, VideoCodec,
        VideoResolution,
    };

    use super::{
        HEADER_BYTES, MAGIC, PROTOCOL_VERSION, ROOM_SHUTDOWN, RoomWorkerCodec,
        SCREEN_AUDIO_FRAME_BYTES, SCREEN_AUDIO_FRAME_HEADER_BYTES, WORKER_SCREEN_AUDIO_FRAME,
        WorkerRoomCodec, WorkerWireError,
    };
    use crate::{
        CaptureCursorMode, CaptureId, CaptureMemoryPath, CaptureMetrics, CapturePipelineMetrics,
        CaptureSourceTypes, CaptureStatus, RoomCommand, RoomCommandEnvelope,
        SCREEN_AUDIO_INTERLEAVED_SAMPLES, ScreenAudioCaptureStatus, ScreenShareRequest,
        VideoCodecSet, WorkerEvent, WorkerEventEnvelope, WorkerFaultCode, WorkerGeneration,
        WorkerMediaCapabilities, WorkerScreenAudioInventory, WorkerScreenAudioTarget,
        WorkerScreenCaptureBackend,
    };

    fn generation() -> WorkerGeneration {
        WorkerGeneration::new(7).expect("non-zero generation")
    }

    fn capture_id() -> CaptureId {
        CaptureId::new(11).expect("non-zero capture ID")
    }

    fn request() -> ScreenShareRequest {
        ScreenShareRequest::new(
            capture_id(),
            CaptureSourceTypes::MONITOR_AND_WINDOW,
            CaptureCursorMode::Embedded,
            VideoCodec::H264,
            VideoResolution::new(2_560, 1_440).expect("valid resolution"),
            60,
            12_000_000,
        )
        .expect("valid request")
    }

    fn screen_audio_inventory() -> WorkerScreenAudioInventory {
        let source_id =
            ScreenAudioSourceId::new("pw-generation-3-target-7").expect("valid source ID");
        let candidate = ScreenAudioCandidate::new(
            source_id.clone(),
            ScreenAudioSourceKind::Application,
            "Game",
        )
        .expect("valid candidate")
        .with_detail(Some("Game audio".into()))
        .with_suggestion("currently playing audio");
        let target =
            WorkerScreenAudioTarget::new(source_id, "41", "Game").expect("valid private target");
        WorkerScreenAudioInventory::new(3, vec![candidate], vec![target]).expect("valid inventory")
    }

    fn media_capabilities() -> WorkerMediaCapabilities {
        WorkerMediaCapabilities::new(
            WorkerScreenCaptureBackend::LinuxPortalPipeWire,
            Some(5),
            Some(CaptureSourceTypes::MONITOR_AND_WINDOW),
            VideoCodecSet::from_codecs([VideoCodec::H264, VideoCodec::Av1]),
            VideoCodecSet::from_codecs([VideoCodec::H264]),
            VideoCodecSet::EMPTY,
            true,
        )
        .expect("consistent capability snapshot")
    }

    fn round_trip_command(command: RoomCommand) -> RoomCommandEnvelope {
        let mut bytes = BytesMut::new();
        RoomWorkerCodec
            .encode(RoomCommandEnvelope::new(generation(), command), &mut bytes)
            .expect("command should encode");
        WorkerRoomCodec
            .decode(&mut bytes)
            .expect("command should decode")
            .expect("complete frame")
    }

    fn round_trip_event(event: WorkerEvent) -> WorkerEventEnvelope {
        let mut bytes = BytesMut::new();
        WorkerRoomCodec
            .encode(WorkerEventEnvelope::new(generation(), event), &mut bytes)
            .expect("event should encode");
        RoomWorkerCodec
            .decode(&mut bytes)
            .expect("event should decode")
            .expect("complete frame")
    }

    fn macos_metrics_event() -> WorkerEvent {
        use tungstn_media::{ScreenShareMacosMetrics, ScreenShareStageTiming};
        let timing = |n| ScreenShareStageTiming {
            samples: n,
            total_us: n + 1,
            max_us: n + 2,
            over_budget: n + 3,
        };
        WorkerEvent::CaptureMetrics {
            capture_id: capture_id(),
            metrics: CaptureMetrics::new(
                CaptureMemoryPath::IoSurface,
                VideoResolution::new(1728, 1116).expect("valid resolution"),
                59_940,
                120,
                3,
                CapturePipelineMetrics::default(),
            )
            .with_macos(Some(ScreenShareMacosMetrics {
                elapsed_us: 1,
                complete_frames: 2,
                idle_frames: 3,
                blank_frames: 4,
                suspended_frames: 5,
                started_frames: 6,
                stopped_frames: 7,
                other_frames: 8,
                missing_image_frames: 9,
                encoder_pending_frames: 10,
                applied_fps_millihertz: 59_940,
                capture_queue_depth: 5,
                unavailable_display_time_frames: 12,
                source_interval: timing(51),
                callback_interval: timing(61),
                display_to_callback: timing(71),
                capture_lock_wait: timing(81),
                capture_callback: timing(11),
                surface_transfer: timing(21),
                encode_submit: timing(31),
                encode_completion: timing(41),
            }))
            .into(),
        }
    }

    #[test]
    fn optional_macos_metrics_round_trip_without_changing_linux_diagnostics() {
        assert_eq!(
            round_trip_event(macos_metrics_event()).into_event(),
            macos_metrics_event()
        );
        let metrics = CaptureMetrics::new(
            CaptureMemoryPath::DmaBuf,
            VideoResolution::new(1920, 1080).expect("resolution"),
            60_000,
            60,
            0,
            CapturePipelineMetrics::default(),
        );
        let decoded = round_trip_event(WorkerEvent::CaptureMetrics {
            capture_id: capture_id(),
            metrics: Box::new(metrics),
        })
        .into_event();
        assert_eq!(
            decoded,
            WorkerEvent::CaptureMetrics {
                capture_id: capture_id(),
                metrics: Box::new(metrics)
            }
        );
        assert_eq!(metrics.macos(), None);
        assert!(
            std::mem::size_of::<WorkerEvent>() <= 128,
            "diagnostics must not inflate frame queue slots"
        );
    }

    #[test]
    fn macos_metrics_reject_unknown_tags_truncated_payloads_and_old_protocol() {
        let mut encoded = BytesMut::new();
        WorkerRoomCodec
            .encode(
                WorkerEventEnvelope::new(generation(), macos_metrics_event()),
                &mut encoded,
            )
            .expect("encode");
        assert_eq!(
            encoded.len(),
            HEADER_BYTES + 593,
            "bounded scalar wire payload"
        );
        let mut invalid_tag = encoded.clone();
        invalid_tag[HEADER_BYTES + 240] = 2;
        assert!(matches!(
            RoomWorkerCodec.decode(&mut invalid_tag),
            Err(WorkerWireError::InvalidField {
                field: "macOS capture metrics presence",
                value: 2
            })
        ));
        // Complete transport frames with every possible truncated diagnostic suffix must fail.
        for length in 240_u32..593 {
            let mut truncated = encoded.clone();
            truncated.truncate(HEADER_BYTES + length as usize);
            truncated[16..20].copy_from_slice(&length.to_be_bytes());
            assert!(
                matches!(
                    RoomWorkerCodec.decode(&mut truncated),
                    Err(WorkerWireError::TruncatedPayload { .. })
                ),
                "length {length}"
            );
        }
        encoded[4..6].copy_from_slice(&(PROTOCOL_VERSION - 1).to_be_bytes());
        assert!(matches!(
            RoomWorkerCodec.decode(&mut encoded),
            Err(WorkerWireError::UnsupportedVersion(version)) if version == PROTOCOL_VERSION - 1
        ));
    }

    #[test]
    fn directional_codecs_round_trip_every_control_shape() {
        let commands = [
            RoomCommand::hello(2_000).expect("valid heartbeat"),
            RoomCommand::StartScreenShare(request()),
            RoomCommand::StopScreenShare {
                capture_id: capture_id(),
            },
            RoomCommand::RequestKeyframe {
                capture_id: capture_id(),
            },
            RoomCommand::set_rate(capture_id(), 6_000_000, 53_000).expect("valid rate"),
            RoomCommand::ProbeMediaCapabilities {
                probe_generation: 9,
            },
            RoomCommand::Ping { nonce: 42 },
            RoomCommand::Shutdown,
        ];
        for command in commands {
            let decoded = round_trip_command(command);
            assert_eq!(decoded.generation(), generation());
        }

        let events = [
            WorkerEvent::Ready {
                max_encoded_access_unit_bytes: 1024,
            },
            WorkerEvent::CaptureStatus {
                capture_id: capture_id(),
                status: CaptureStatus::Capturing,
            },
            WorkerEvent::CaptureMetrics {
                capture_id: capture_id(),
                metrics: CaptureMetrics::new(
                    CaptureMemoryPath::DmaBuf,
                    VideoResolution::new(2_560, 1_440).expect("valid resolution"),
                    59_940,
                    120,
                    3,
                    CapturePipelineMetrics::default(),
                )
                .into(),
            },
            WorkerEvent::MediaCapabilities {
                probe_generation: 9,
                capabilities: media_capabilities(),
            },
            WorkerEvent::Pong { nonce: 42 },
            WorkerEvent::Fault {
                capture_id: Some(capture_id()),
                code: WorkerFaultCode::SourceEnded,
            },
            WorkerEvent::Stopped,
        ];
        for event in events {
            let decoded = round_trip_event(event);
            assert_eq!(decoded.generation(), generation());
        }
    }

    #[test]
    fn selected_sources_and_active_encoder_facts_round_trip() {
        use crate::CaptureEncoderInfo;
        use std::num::{NonZeroU32, NonZeroU64};
        use tungstn_media::{ScreenShareSource, VideoAccelerationKind};

        for source in [
            ScreenShareSource::WindowsDisplay {
                monitor: NonZeroU64::new(0x20_0000_0000_0001).expect("native identity"),
                device_name_hash: u64::MAX,
            },
            ScreenShareSource::WindowsWindow {
                window: NonZeroU64::new(0x20_0000_0000_0001).expect("native identity"),
                owner_pid: NonZeroU32::new(42).expect("owner"),
                process_started: NonZeroU64::new(134_064_200_000_000_000).expect("process birth"),
            },
            ScreenShareSource::SystemPicker,
            ScreenShareSource::Display {
                display_id: NonZeroU32::new(42).expect("nonzero"),
            },
            ScreenShareSource::Window {
                window_id: NonZeroU32::new(312).expect("nonzero"),
                owner_pid: NonZeroU32::new(123).expect("nonzero"),
            },
        ] {
            let request = request().with_source(source).expect("valid selection");
            assert_eq!(
                round_trip_command(RoomCommand::StartScreenShare(request)).into_command(),
                RoomCommand::StartScreenShare(request)
            );
        }
        let encoder = CaptureEncoderInfo::new(
            "com.apple.videotoolbox.videoencoder.ave.avc",
            VideoCodec::H264,
            VideoAccelerationKind::Hardware,
        )
        .expect("valid encoder");
        let event = WorkerEvent::CaptureEncoder {
            capture_id: capture_id(),
            encoder: encoder.clone(),
        };
        assert_eq!(
            round_trip_event(event).into_event(),
            WorkerEvent::CaptureEncoder {
                capture_id: capture_id(),
                encoder,
            }
        );
        assert!(
            CaptureEncoderInfo::new("", VideoCodec::Av1, VideoAccelerationKind::Hardware).is_err()
        );
        assert!(
            CaptureEncoderInfo::new(
                "x".repeat(257),
                VideoCodec::Av1,
                VideoAccelerationKind::Hardware
            )
            .is_err()
        );
    }

    #[test]
    fn selected_source_wire_rejects_missing_and_invalid_identity() {
        for selection in [
            [1, 0, 0, 0, 0, 0, 0, 0, 0],
            [1, 0, 0, 0, 1, 0, 0, 0, 2],
            [2, 0, 0, 0, 1, 0, 0, 0, 0],
            [2, 0, 0, 0, 1, 255, 255, 255, 255],
            [3, 0, 0, 0, 1, 0, 0, 0, 2],
        ] {
            let mut bytes = BytesMut::new();
            RoomWorkerCodec
                .encode(
                    RoomCommandEnvelope::new(
                        generation(),
                        RoomCommand::StartScreenShare(request()),
                    ),
                    &mut bytes,
                )
                .expect("valid request");
            bytes[HEADER_BYTES + 32..].copy_from_slice(&selection);
            assert!(WorkerRoomCodec.decode(&mut bytes).is_err());
        }
    }

    #[test]
    fn encoded_access_unit_round_trip_preserves_owned_media_metadata() {
        let access_unit = EncodedAccessUnit::new(
            VideoCodec::Av1,
            Bytes::from_static(&[0x12, 0x34, 0x56]),
            MediaTimestamp::from_micros(99_123),
            EncodedFrameType::Key,
            VideoResolution::new(1_920, 1_080).expect("valid resolution"),
            CodecConfigEpoch::new(3),
        )
        .expect("valid access unit");
        let decoded = round_trip_event(WorkerEvent::EncodedAccessUnit {
            capture_id: capture_id(),
            access_unit,
        });
        let WorkerEvent::EncodedAccessUnit {
            capture_id: decoded_capture_id,
            access_unit: decoded_access_unit,
        } = decoded.into_event()
        else {
            panic!("expected encoded access unit");
        };
        assert_eq!(decoded_capture_id, capture_id());
        assert_eq!(decoded_access_unit.codec(), VideoCodec::Av1);
        assert_eq!(decoded_access_unit.payload(), [0x12, 0x34, 0x56]);
        assert_eq!(decoded_access_unit.timestamp().as_micros(), 99_123);
        assert_eq!(decoded_access_unit.codec_config_epoch().get(), 3);
    }

    #[test]
    fn screen_audio_commands_and_events_round_trip_private_targets_and_exact_pcm() {
        let inventory = screen_audio_inventory();
        let target = inventory
            .resolve(inventory.candidates()[0].id())
            .expect("candidate should resolve");
        let commands = [
            RoomCommand::DiscoverScreenAudio {
                inventory_generation: 3,
            },
            RoomCommand::StartScreenAudio {
                capture_id: capture_id(),
                target,
            },
            RoomCommand::StopScreenAudio {
                capture_id: capture_id(),
            },
        ];
        for command in commands {
            let decoded = round_trip_command(command);
            assert_eq!(decoded.generation(), generation());
        }

        let events = [
            WorkerEvent::ScreenAudioInventory(inventory),
            WorkerEvent::ScreenAudioStatus {
                capture_id: capture_id(),
                status: ScreenAudioCaptureStatus::Capturing,
            },
            WorkerEvent::ScreenAudioFrame {
                capture_id: capture_id(),
                sequence: 1,
                capture_timestamp_us: 123_456_789,
                samples: vec![17; SCREEN_AUDIO_INTERLEAVED_SAMPLES].into_boxed_slice(),
            },
            WorkerEvent::Fault {
                capture_id: Some(capture_id()),
                code: WorkerFaultCode::ScreenAudioCaptureFailed,
            },
        ];
        for event in events {
            let decoded = round_trip_event(event);
            assert_eq!(decoded.generation(), generation());
        }
    }

    #[test]
    fn screen_audio_frame_round_trips_capture_timestamp_and_exact_wire_length() {
        assert_eq!(PROTOCOL_VERSION, 11);
        let mut samples = vec![0_i16; SCREEN_AUDIO_INTERLEAVED_SAMPLES];
        samples[0] = i16::MIN;
        samples[1] = -1;
        samples[2] = 0;
        samples[3] = 17;
        samples[SCREEN_AUDIO_INTERLEAVED_SAMPLES - 1] = i16::MAX;

        for capture_timestamp_us in [0_u64, 0x0123_4567_89ab_cdef, u64::MAX] {
            let mut encoded = BytesMut::new();
            WorkerRoomCodec
                .encode(
                    WorkerEventEnvelope::new(
                        generation(),
                        WorkerEvent::ScreenAudioFrame {
                            capture_id: capture_id(),
                            sequence: 42,
                            capture_timestamp_us,
                            samples: samples.clone().into_boxed_slice(),
                        },
                    ),
                    &mut encoded,
                )
                .expect("screen-audio frame should encode");
            assert_eq!(
                encoded.len(),
                HEADER_BYTES + SCREEN_AUDIO_FRAME_HEADER_BYTES + SCREEN_AUDIO_FRAME_BYTES
            );

            let decoded = RoomWorkerCodec
                .decode(&mut encoded)
                .expect("screen-audio frame should decode")
                .expect("complete screen-audio frame");
            let WorkerEvent::ScreenAudioFrame {
                capture_id: decoded_capture_id,
                sequence,
                capture_timestamp_us: decoded_ts,
                samples: decoded_samples,
            } = decoded.into_event()
            else {
                panic!("expected screen-audio frame");
            };
            assert_eq!(decoded_capture_id, capture_id());
            assert_eq!(sequence, 42);
            assert_eq!(decoded_ts, capture_timestamp_us);
            assert_eq!(&*decoded_samples, samples.as_slice());
        }
    }

    #[test]
    fn screen_audio_wire_rejects_malformed_truncated_oversized_and_v10_frames() {
        let mut encoded = BytesMut::new();
        WorkerRoomCodec
            .encode(
                WorkerEventEnvelope::new(
                    generation(),
                    WorkerEvent::ScreenAudioFrame {
                        capture_id: capture_id(),
                        sequence: 7,
                        capture_timestamp_us: 99_000,
                        samples: vec![5; SCREEN_AUDIO_INTERLEAVED_SAMPLES].into_boxed_slice(),
                    },
                ),
                &mut encoded,
            )
            .expect("encode valid screen-audio frame");

        // Reject protocol v10 frame header.
        let mut old_version = encoded.clone();
        old_version[4..6].copy_from_slice(&10_u16.to_be_bytes());
        assert!(matches!(
            RoomWorkerCodec.decode(&mut old_version),
            Err(WorkerWireError::UnsupportedVersion(10))
        ));

        // Reject truncated payloads (including old v10 16-byte header length and mid-timestamp truncation).
        for truncated_len in [
            0_u32,
            8,
            16,
            23,
            (16 + SCREEN_AUDIO_FRAME_BYTES) as u32,
            (SCREEN_AUDIO_FRAME_HEADER_BYTES + SCREEN_AUDIO_FRAME_BYTES - 1) as u32,
        ] {
            let mut truncated = encoded.clone();
            truncated.truncate(HEADER_BYTES + truncated_len as usize);
            truncated[16..20].copy_from_slice(&truncated_len.to_be_bytes());
            assert!(
                matches!(
                    RoomWorkerCodec.decode(&mut truncated),
                    Err(WorkerWireError::TruncatedPayload {
                        kind: WORKER_SCREEN_AUDIO_FRAME
                    })
                ),
                "expected TruncatedPayload for payload length {truncated_len}"
            );
        }

        // Reject oversized payload (+1 byte over fixed v11 wire length).
        let mut oversized = encoded.clone();
        let over_len = (SCREEN_AUDIO_FRAME_HEADER_BYTES + SCREEN_AUDIO_FRAME_BYTES + 1) as u32;
        oversized[16..20].copy_from_slice(&over_len.to_be_bytes());
        oversized.put_u8(0);
        assert!(matches!(
            RoomWorkerCodec.decode(&mut oversized),
            Err(WorkerWireError::OversizedPayload {
                kind: WORKER_SCREEN_AUDIO_FRAME,
                ..
            })
        ));

        // Reject zero capture_id on the wire.
        let mut zero_capture = encoded.clone();
        zero_capture[HEADER_BYTES..HEADER_BYTES + 8].copy_from_slice(&0_u64.to_be_bytes());
        assert!(matches!(
            RoomWorkerCodec.decode(&mut zero_capture),
            Err(WorkerWireError::Contract(_))
        ));

        // Reject zero sequence on the wire.
        let mut zero_sequence = encoded;
        zero_sequence[HEADER_BYTES + 8..HEADER_BYTES + 16].copy_from_slice(&0_u64.to_be_bytes());
        assert!(matches!(
            RoomWorkerCodec.decode(&mut zero_sequence),
            Err(WorkerWireError::InvalidField {
                field: "screen-audio frame sequence",
                value: 0,
            })
        ));
    }

    #[test]
    fn screen_audio_wire_rejects_non_ten_millisecond_pcm() {
        let mut bytes = BytesMut::new();
        let result = WorkerRoomCodec.encode(
            WorkerEventEnvelope::new(
                generation(),
                WorkerEvent::ScreenAudioFrame {
                    capture_id: capture_id(),
                    sequence: 1,
                    capture_timestamp_us: 10_000,
                    samples: vec![0; SCREEN_AUDIO_INTERLEAVED_SAMPLES - 1].into_boxed_slice(),
                },
            ),
            &mut bytes,
        );
        assert!(matches!(result, Err(WorkerWireError::InvalidField { .. })));
    }

    #[test]
    fn screen_audio_wire_rejects_zero_sequence() {
        let mut bytes = BytesMut::new();
        let result = WorkerRoomCodec.encode(
            WorkerEventEnvelope::new(
                generation(),
                WorkerEvent::ScreenAudioFrame {
                    capture_id: capture_id(),
                    sequence: 0,
                    capture_timestamp_us: 10_000,
                    samples: vec![0; SCREEN_AUDIO_INTERLEAVED_SAMPLES].into_boxed_slice(),
                },
            ),
            &mut bytes,
        );
        assert!(matches!(result, Err(WorkerWireError::InvalidField { .. })));
    }

    #[test]
    fn decoder_waits_for_a_complete_bounded_frame() {
        let mut complete = BytesMut::new();
        RoomWorkerCodec
            .encode(
                RoomCommandEnvelope::new(generation(), RoomCommand::Ping { nonce: 7 }),
                &mut complete,
            )
            .expect("ping should encode");
        let tail = complete.split_off(HEADER_BYTES - 1);
        assert!(
            WorkerRoomCodec
                .decode(&mut complete)
                .expect("partial frame is not invalid")
                .is_none()
        );
        complete.extend_from_slice(&tail);
        assert!(
            WorkerRoomCodec
                .decode(&mut complete)
                .expect("complete frame should decode")
                .is_some()
        );
    }

    #[test]
    fn wrong_direction_and_oversized_headers_fail_before_payload_arrives() {
        let mut wrong_direction = BytesMut::new();
        RoomWorkerCodec
            .encode(
                RoomCommandEnvelope::new(generation(), RoomCommand::Shutdown),
                &mut wrong_direction,
            )
            .expect("shutdown should encode");
        assert!(matches!(
            RoomWorkerCodec.decode(&mut wrong_direction),
            Err(WorkerWireError::UnexpectedMessageKind(ROOM_SHUTDOWN))
        ));

        let mut oversized = BytesMut::new();
        oversized.extend_from_slice(&MAGIC);
        oversized.put_u16(PROTOCOL_VERSION);
        oversized.put_u16(ROOM_SHUTDOWN);
        oversized.put_u64(generation().get());
        oversized.put_u32(1);
        assert!(matches!(
            WorkerRoomCodec.decode(&mut oversized),
            Err(WorkerWireError::OversizedPayload { .. })
        ));
    }

    #[test]
    fn invalid_magic_and_generation_are_protocol_faults() {
        let mut bytes = BytesMut::from(&b"NOPE\0\x01\0\x07\0\0\0\0\0\0\0\x01\0\0\0\0"[..]);
        assert!(matches!(
            WorkerRoomCodec.decode(&mut bytes),
            Err(WorkerWireError::InvalidMagic)
        ));

        let mut zero_generation = BytesMut::new();
        zero_generation.extend_from_slice(&MAGIC);
        zero_generation.put_u16(PROTOCOL_VERSION);
        zero_generation.put_u16(ROOM_SHUTDOWN);
        zero_generation.put_u64(0);
        zero_generation.put_u32(0);
        assert!(matches!(
            WorkerRoomCodec.decode(&mut zero_generation),
            Err(WorkerWireError::Contract(_))
        ));
    }
}

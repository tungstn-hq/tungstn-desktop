//! Translation between portable native-media contracts and Electron IPC DTOs.

use tungstn_ipc_types::{
    RoomSoundboardPolicy, VoipAudioDeviceInfo, VoipAudioDeviceKind, VoipAudioProcessingConfig,
    VoipAudioSessionConfig, VoipJitterBufferMinimumDelayState, VoipMediaConnectionQuality,
    VoipMediaParticipant, VoipMediaParticipantState, VoipMediaPublication,
    VoipMediaPublicationKind, VoipMediaPublicationSource, VoipMediaSessionLifecycle,
    VoipMediaSessionSnapshot, VoipMediaSubscriptionState, VoipScreenAudioCandidate,
    VoipScreenAudioSourceKind, VoipScreenCaptureBackend, VoipScreenCaptureMemoryPath,
    VoipScreenCaptureSourceKind, VoipScreenShareCapabilities, VoipScreenShareMacosMetrics,
    VoipScreenSharePipelineMetrics, VoipScreenShareRuntime, VoipScreenShareStageTiming,
    VoipVideoAcceleration, VoipVideoCodec, VoipVideoStreamDirection, VoipVideoStreamStats,
};
use tungstn_media::{
    AudioDeviceId, AudioDeviceInfo, AudioDeviceInventory, AudioDeviceKind, AudioDeviceSelection,
    AudioProcessingConfig, AudioSessionConfig, JitterBufferMinimumDelayState,
    MediaConnectionQuality, MediaParticipantSnapshot, MediaParticipantState, MediaPublicationKind,
    MediaPublicationSnapshot, MediaPublicationSource, MediaSessionLifecycle, MediaSessionSnapshot,
    MediaSubscriptionState, ScreenAudioCandidate, ScreenAudioSourceKind, ScreenShareCaptureBackend,
    ScreenShareMemoryPath, ScreenShareRuntimeSnapshot, ScreenShareStageTiming,
    VideoAccelerationKind, VideoCodec, VideoStreamDirection, VideoStreamStats,
};
use tungstn_media_worker_protocol::{
    VideoCodecSet, WorkerMediaCapabilities, WorkerScreenCaptureBackend,
};

use crate::error::{CoreError, Result};

pub(super) fn audio_config_from_ipc(config: &VoipAudioSessionConfig) -> Result<AudioSessionConfig> {
    Ok(AudioSessionConfig::new(
        device_selection_from_ipc(config.input_device_id.as_deref())?,
        device_selection_from_ipc(config.output_device_id.as_deref())?,
        AudioProcessingConfig::new(
            config.processing.echo_cancellation,
            config.processing.noise_suppression,
            config.processing.automatic_gain_control,
        ),
        config.microphone_muted,
        config.deafened,
    ))
}

pub(super) fn project_video_stream_stats(stats: VideoStreamStats) -> VoipVideoStreamStats {
    VoipVideoStreamStats {
        direction: match stats.direction {
            VideoStreamDirection::Incoming => VoipVideoStreamDirection::Incoming,
            VideoStreamDirection::Outgoing => VoipVideoStreamDirection::Outgoing,
        },
        sampled_at_ms: stats.sampled_at_ms,
        mime_type: stats.mime_type.into(),
        payload_type: stats.payload_type,
        receiver_id: stats.receiver_id.map(Into::into),
        mid: stats.mid.map(Into::into),
        ssrc: stats.ssrc,
        implementation: stats.implementation.map(Into::into),
        power_efficient: stats.power_efficient,
        frame_width: stats.frame_width,
        frame_height: stats.frame_height,
        frames_per_second_millihertz: stats.frames_per_second_millihertz,
        bytes: stats.bytes,
        packets: stats.packets,
        packets_lost: stats.packets_lost,
        frames_received: stats.frames_received,
        frames_decoded: stats.frames_decoded,
        frames_rendered: stats.frames_rendered,
        frames_dropped: stats.frames_dropped,
        frames_sent: stats.frames_sent,
        frames_encoded: stats.frames_encoded,
        key_frames: stats.key_frames,
        qp_sum: stats.qp_sum,
        jitter_micros: stats.jitter_micros,
        jitter_buffer_delay_micros: stats.jitter_buffer_delay_micros,
        jitter_buffer_target_delay_micros: stats.jitter_buffer_target_delay_micros,
        jitter_buffer_minimum_delay_micros: stats.jitter_buffer_minimum_delay_micros,
        jitter_buffer_emitted_count: stats.jitter_buffer_emitted_count,
        configured_jitter_buffer_minimum_delay_micros: stats
            .configured_jitter_buffer_minimum_delay_micros,
        jitter_buffer_minimum_delay_state: match stats.jitter_buffer_minimum_delay_state {
            JitterBufferMinimumDelayState::NotConfigured => {
                VoipJitterBufferMinimumDelayState::NotConfigured
            }
            JitterBufferMinimumDelayState::Deferred => VoipJitterBufferMinimumDelayState::Deferred,
            JitterBufferMinimumDelayState::Requested => {
                VoipJitterBufferMinimumDelayState::Requested
            }
            JitterBufferMinimumDelayState::Unavailable => {
                VoipJitterBufferMinimumDelayState::Unavailable
            }
        },
        total_inter_frame_delay_micros: stats.total_inter_frame_delay_micros,
        total_decode_time_micros: stats.total_decode_time_micros,
        packets_discarded: stats.packets_discarded,
        retransmitted_packets_received: stats.retransmitted_packets_received,
        nack_count: stats.nack_count,
        fir_count: stats.fir_count,
        pli_count: stats.pli_count,
        target_bitrate_bps: stats.target_bitrate_bps,
        round_trip_time_micros: stats.round_trip_time_micros,
        fraction_lost_ppm: stats.fraction_lost_ppm,
        available_incoming_bitrate_bps: stats.available_incoming_bitrate_bps,
        candidate_pair_id: stats.candidate_pair_id.map(Into::into),
        local_candidate_id: stats.local_candidate_id.map(Into::into),
        remote_candidate_id: stats.remote_candidate_id.map(Into::into),
        quality_limitation_reason: stats.quality_limitation_reason.map(Into::into),
        native_receive: stats
            .native_receive
            .map(|stats| Box::new(project_receive_diagnostics(*stats))),
        scalability_mode: stats.scalability_mode.map(Into::into),
    }
}

/// Room-session metadata layered onto a native `MediaSessionSnapshot` for Electron projection.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(super) struct MediaSnapshotOverlay {
    pub soundboard_policy: RoomSoundboardPolicy,
    pub initial_key_share_completed: bool,
    pub has_non_msc4577_peers: bool,
}

#[cfg(test)]
pub(super) fn project_media_snapshot(snapshot: &MediaSessionSnapshot) -> VoipMediaSessionSnapshot {
    project_media_snapshot_with_overlay(snapshot, MediaSnapshotOverlay::default())
}

pub(super) fn project_media_snapshot_with_overlay(
    snapshot: &MediaSessionSnapshot,
    overlay: MediaSnapshotOverlay,
) -> VoipMediaSessionSnapshot {
    let audio_devices = project_audio_inventory(snapshot.audio_devices());

    VoipMediaSessionSnapshot {
        session_id: snapshot.session_id().as_str().to_owned(),
        generation: snapshot.generation().get(),
        revision: snapshot.revision(),
        lifecycle: project_lifecycle(snapshot.lifecycle()),
        audio: project_audio_config(snapshot.audio()),
        audio_devices,
        participants: snapshot
            .participants()
            .iter()
            .map(project_participant)
            .collect(),
        screen_share: snapshot.screen_share().map(project_screen_share),
        can_publish_data: snapshot.can_publish_data(),
        soundboard_policy: overlay.soundboard_policy,
        initial_key_share_completed: overlay.initial_key_share_completed,
        has_non_msc4577_peers: overlay.has_non_msc4577_peers,
    }
}

pub(super) fn project_screen_share(
    snapshot: &ScreenShareRuntimeSnapshot,
) -> VoipScreenShareRuntime {
    let resolution = snapshot.resolution();
    VoipScreenShareRuntime {
        backend: project_capture_backend(snapshot.backend()),
        memory_path: match snapshot.memory_path() {
            ScreenShareMemoryPath::HardwareZeroCopy => {
                VoipScreenCaptureMemoryPath::HardwareZeroCopy
            }
            ScreenShareMemoryPath::CpuCopy => VoipScreenCaptureMemoryPath::CpuCopy,
            ScreenShareMemoryPath::NativeSurface => VoipScreenCaptureMemoryPath::NativeSurface,
        },
        encoder: snapshot.encoder().as_str().to_owned(),
        codec: project_video_codec(snapshot.codec()),
        acceleration: match snapshot.acceleration() {
            VideoAccelerationKind::Hardware => VoipVideoAcceleration::Hardware,
            VideoAccelerationKind::Software => VoipVideoAcceleration::Software,
        },
        width: resolution.width(),
        height: resolution.height(),
        target_fps: snapshot.target_fps(),
        requested_bitrate_bps: snapshot.requested_bitrate_bps(),
        requested_fps_millihertz: snapshot.requested_fps_millihertz(),
        effective_bitrate_bps: snapshot.effective_bitrate_bps(),
        effective_fps_millihertz: snapshot.effective_fps_millihertz(),
        actual_fps_millihertz: snapshot.actual_fps_millihertz(),
        encoded_frames: snapshot.encoded_frames(),
        dropped_frames: snapshot.dropped_frames(),
        pipeline_metrics: {
            let metrics = snapshot.pipeline_metrics();
            VoipScreenSharePipelineMetrics {
                capture_arrivals: metrics.capture_arrivals,
                admission_skips: metrics.admission_skips,
                ring_full_drops: metrics.ring_full_drops,
                surface_starvation_drops: metrics.surface_starvation_drops,
                conversions_submitted: metrics.conversions_submitted,
                conversions_completed: metrics.conversions_completed,
                frames_forwarded: metrics.frames_forwarded,
                vpp_fallbacks: metrics.vpp_fallbacks,
                cadence_frames_received: metrics.cadence_frames_received,
                cadence_buffer_overflow_drops: metrics.cadence_buffer_overflow_drops,
                cadence_buffer_depth: metrics.cadence_buffer_depth,
                cadence_rebuffer_events: metrics.cadence_rebuffer_events,
                cadence_ticks: metrics.cadence_ticks,
                cadence_scheduler_missed_ticks: metrics.cadence_scheduler_missed_ticks,
                ticks_without_frame: metrics.ticks_without_frame,
                static_suppression_ticks: metrics.static_suppression_ticks,
                frames_submitted: metrics.frames_submitted,
                encode_submit_total_us: metrics.encode_submit_total_us,
                encode_submit_max_us: metrics.encode_submit_max_us,
                encoder_poll_total_us: metrics.encoder_poll_total_us,
                encoder_poll_max_us: metrics.encoder_poll_max_us,
                deadline_lateness_max_us: metrics.deadline_lateness_max_us,
                outputs_ready: metrics.outputs_ready,
                outputs_delivered: metrics.outputs_delivered,
                delivery_drops: metrics.delivery_drops,
            }
        },
        macos_metrics: snapshot
            .macos_metrics()
            .map(|metrics| VoipScreenShareMacosMetrics {
                elapsed_us: metrics.elapsed_us,
                complete_frames: metrics.complete_frames,
                idle_frames: metrics.idle_frames,
                blank_frames: metrics.blank_frames,
                suspended_frames: metrics.suspended_frames,
                started_frames: metrics.started_frames,
                stopped_frames: metrics.stopped_frames,
                other_frames: metrics.other_frames,
                missing_image_frames: metrics.missing_image_frames,
                encoder_pending_frames: metrics.encoder_pending_frames,
                applied_fps_millihertz: metrics.applied_fps_millihertz,
                capture_queue_depth: metrics.capture_queue_depth,
                unavailable_display_time_frames: metrics.unavailable_display_time_frames,
                source_interval: project_stage_timing(metrics.source_interval),
                callback_interval: project_stage_timing(metrics.callback_interval),
                display_to_callback: project_stage_timing(metrics.display_to_callback),
                capture_lock_wait: project_stage_timing(metrics.capture_lock_wait),
                capture_callback: project_stage_timing(metrics.capture_callback),
                surface_transfer: project_stage_timing(metrics.surface_transfer),
                encode_submit: project_stage_timing(metrics.encode_submit),
                encode_completion: project_stage_timing(metrics.encode_completion),
            }),
        fallback_reason: snapshot.fallback_reason().map(str::to_owned),
    }
}

fn project_stage_timing(timing: ScreenShareStageTiming) -> VoipScreenShareStageTiming {
    VoipScreenShareStageTiming {
        samples: timing.samples,
        total_us: timing.total_us,
        max_us: timing.max_us,
        over_budget: timing.over_budget,
    }
}

pub(super) fn project_screen_share_capabilities(
    capabilities: WorkerMediaCapabilities,
) -> VoipScreenShareCapabilities {
    let source_types = capabilities.source_types();
    let mut projected_sources = Vec::with_capacity(2);
    if source_types.is_some_and(|types| types.includes_monitor()) {
        projected_sources.push(VoipScreenCaptureSourceKind::Monitor);
    }
    if source_types.is_some_and(|types| types.includes_window()) {
        projected_sources.push(VoipScreenCaptureSourceKind::Window);
    }
    let unavailable_reason = if capabilities.backend() == WorkerScreenCaptureBackend::Unsupported {
        Some("Native screen capture is not implemented on this platform.".to_owned())
    } else if !capabilities.capture_available() {
        Some("No compatible native screen-capture portal or source types were found.".to_owned())
    } else if capabilities.publishable_hardware_codecs().is_empty()
        && capabilities.publishable_software_codecs().is_empty()
    {
        Some("No encoder supported by the native publication path was found.".to_owned())
    } else {
        None
    };

    VoipScreenShareCapabilities {
        backend: project_worker_capture_backend(capabilities.backend()),
        capture_available: capabilities.capture_available(),
        source_types: projected_sources,
        portal_interface_version: capabilities.portal_interface_version(),
        hardware_zero_copy_eligible: capabilities.hardware_zero_copy_eligible(),
        detected_hardware_codecs: project_codec_set(capabilities.detected_hardware_codecs()),
        publishable_hardware_codecs: project_codec_set(capabilities.publishable_hardware_codecs()),
        publishable_software_codecs: project_codec_set(capabilities.publishable_software_codecs()),
        e2ee_supported: capabilities.e2ee_supported(),
        unavailable_reason,
    }
}

fn project_codec_set(codecs: VideoCodecSet) -> Vec<VoipVideoCodec> {
    codecs.iter().map(project_video_codec).collect()
}

const fn project_video_codec(codec: VideoCodec) -> VoipVideoCodec {
    match codec {
        VideoCodec::H264 => VoipVideoCodec::H264,
        VideoCodec::H265 => VoipVideoCodec::H265,
        VideoCodec::Vp8 => VoipVideoCodec::Vp8,
        VideoCodec::Vp9 => VoipVideoCodec::Vp9,
        VideoCodec::Av1 => VoipVideoCodec::Av1,
    }
}

pub(super) const fn video_codec_from_ipc(codec: VoipVideoCodec) -> VideoCodec {
    match codec {
        VoipVideoCodec::H264 => VideoCodec::H264,
        VoipVideoCodec::H265 => VideoCodec::H265,
        VoipVideoCodec::Vp8 => VideoCodec::Vp8,
        VoipVideoCodec::Vp9 => VideoCodec::Vp9,
        VoipVideoCodec::Av1 => VideoCodec::Av1,
    }
}

const fn project_capture_backend(backend: ScreenShareCaptureBackend) -> VoipScreenCaptureBackend {
    match backend {
        ScreenShareCaptureBackend::LinuxPortalPipeWire => {
            VoipScreenCaptureBackend::LinuxPortalPipeWire
        }
        ScreenShareCaptureBackend::MacScreenCaptureKit => {
            VoipScreenCaptureBackend::MacScreenCaptureKit
        }
        ScreenShareCaptureBackend::WindowsGraphicsCapture => {
            VoipScreenCaptureBackend::WindowsGraphicsCapture
        }
        ScreenShareCaptureBackend::Unsupported => VoipScreenCaptureBackend::Unsupported,
    }
}

const fn project_worker_capture_backend(
    backend: WorkerScreenCaptureBackend,
) -> VoipScreenCaptureBackend {
    match backend {
        WorkerScreenCaptureBackend::LinuxPortalPipeWire => {
            VoipScreenCaptureBackend::LinuxPortalPipeWire
        }
        WorkerScreenCaptureBackend::MacScreenCaptureKit => {
            VoipScreenCaptureBackend::MacScreenCaptureKit
        }
        WorkerScreenCaptureBackend::WindowsGraphicsCapture => {
            VoipScreenCaptureBackend::WindowsGraphicsCapture
        }
        WorkerScreenCaptureBackend::Unsupported => VoipScreenCaptureBackend::Unsupported,
    }
}

pub(super) fn project_audio_inventory(
    inventory: &AudioDeviceInventory,
) -> Vec<VoipAudioDeviceInfo> {
    inventory
        .inputs()
        .iter()
        .chain(inventory.outputs())
        .map(project_audio_device)
        .collect()
}

pub(super) fn project_screen_audio_candidate(
    candidate: &ScreenAudioCandidate,
) -> VoipScreenAudioCandidate {
    VoipScreenAudioCandidate {
        id: candidate.id().as_str().to_owned(),
        kind: match candidate.kind() {
            ScreenAudioSourceKind::Application => VoipScreenAudioSourceKind::Application,
            ScreenAudioSourceKind::SystemOutput => VoipScreenAudioSourceKind::SystemOutput,
        },
        label: candidate.label().to_owned(),
        detail: candidate.detail().map(str::to_owned),
        suggested: candidate.suggested(),
        suggestion_reason: candidate.suggestion_reason().map(str::to_owned),
        available: candidate.available(),
        unavailable_reason: candidate.unavailable_reason().map(str::to_owned),
    }
}

pub(super) fn device_selection_from_ipc(device_id: Option<&str>) -> Result<AudioDeviceSelection> {
    device_id.map_or(Ok(AudioDeviceSelection::SystemDefault), |device_id| {
        AudioDeviceId::new(device_id.to_owned())
            .map(AudioDeviceSelection::Device)
            .map_err(|error| CoreError::msg(error.to_string()))
    })
}

fn project_audio_config(config: &AudioSessionConfig) -> VoipAudioSessionConfig {
    let processing = config.processing();
    VoipAudioSessionConfig {
        input_device_id: project_device_selection(config.input()),
        output_device_id: project_device_selection(config.output()),
        processing: VoipAudioProcessingConfig {
            echo_cancellation: processing.echo_cancellation(),
            noise_suppression: processing.noise_suppression(),
            automatic_gain_control: processing.automatic_gain_control(),
        },
        microphone_muted: config.microphone_muted(),
        deafened: config.deafened(),
    }
}

fn project_device_selection(selection: &AudioDeviceSelection) -> Option<String> {
    match selection {
        AudioDeviceSelection::SystemDefault => None,
        AudioDeviceSelection::Device(device_id) => Some(device_id.as_str().to_owned()),
    }
}

fn project_audio_device(device: &AudioDeviceInfo) -> VoipAudioDeviceInfo {
    VoipAudioDeviceInfo {
        id: device.id().as_str().to_owned(),
        name: device.name().to_owned(),
        kind: match device.kind() {
            AudioDeviceKind::Input => VoipAudioDeviceKind::Input,
            AudioDeviceKind::Output => VoipAudioDeviceKind::Output,
        },
    }
}

fn project_lifecycle(lifecycle: MediaSessionLifecycle) -> VoipMediaSessionLifecycle {
    match lifecycle {
        MediaSessionLifecycle::Connecting => VoipMediaSessionLifecycle::Connecting,
        MediaSessionLifecycle::Joined => VoipMediaSessionLifecycle::Joined,
        MediaSessionLifecycle::Reconnecting => VoipMediaSessionLifecycle::Reconnecting,
        MediaSessionLifecycle::Closing => VoipMediaSessionLifecycle::Closing,
        MediaSessionLifecycle::Closed => VoipMediaSessionLifecycle::Closed,
        MediaSessionLifecycle::Failed => VoipMediaSessionLifecycle::Failed,
    }
}

fn project_participant(participant: &MediaParticipantSnapshot) -> VoipMediaParticipant {
    VoipMediaParticipant {
        id: participant.id().as_str().to_owned(),
        identity: participant.identity().to_owned(),
        name: participant.name().to_owned(),
        local: participant.local(),
        state: match participant.state() {
            MediaParticipantState::Joining => VoipMediaParticipantState::Joining,
            MediaParticipantState::Joined => VoipMediaParticipantState::Joined,
            MediaParticipantState::Active => VoipMediaParticipantState::Active,
            MediaParticipantState::Disconnected => VoipMediaParticipantState::Disconnected,
        },
        connection_quality: match participant.connection_quality() {
            MediaConnectionQuality::Excellent => VoipMediaConnectionQuality::Excellent,
            MediaConnectionQuality::Good => VoipMediaConnectionQuality::Good,
            MediaConnectionQuality::Poor => VoipMediaConnectionQuality::Poor,
            MediaConnectionQuality::Lost => VoipMediaConnectionQuality::Lost,
        },
        speaking: participant.speaking(),
        encrypted: participant.encrypted(),
        publications: participant
            .publications()
            .iter()
            .map(project_publication)
            .collect(),
    }
}

fn project_publication(publication: &MediaPublicationSnapshot) -> VoipMediaPublication {
    VoipMediaPublication {
        id: publication.id().as_str().to_owned(),
        name: publication.name().to_owned(),
        kind: match publication.kind() {
            MediaPublicationKind::Audio => VoipMediaPublicationKind::Audio,
            MediaPublicationKind::Video => VoipMediaPublicationKind::Video,
        },
        source: match publication.source() {
            MediaPublicationSource::Unknown => VoipMediaPublicationSource::Unknown,
            MediaPublicationSource::Camera => VoipMediaPublicationSource::Camera,
            MediaPublicationSource::Microphone => VoipMediaPublicationSource::Microphone,
            MediaPublicationSource::ScreenShare => VoipMediaPublicationSource::ScreenShare,
            MediaPublicationSource::ScreenShareAudio => {
                VoipMediaPublicationSource::ScreenShareAudio
            }
        },
        mime_type: publication.mime_type().to_owned(),
        muted: publication.muted(),
        encrypted: publication.encrypted(),
        subscription: match publication.subscription() {
            MediaSubscriptionState::Local => VoipMediaSubscriptionState::Local,
            MediaSubscriptionState::Desired => VoipMediaSubscriptionState::Desired,
            MediaSubscriptionState::Subscribed => VoipMediaSubscriptionState::Subscribed,
            MediaSubscriptionState::Unsubscribed => VoipMediaSubscriptionState::Unsubscribed,
        },
    }
}

fn project_decoder_diagnostics(
    stats: tungstn_media::VideoDecoderDiagnostics,
) -> tungstn_ipc_types::VoipVideoDecoderDiagnostics {
    tungstn_ipc_types::VoipVideoDecoderDiagnostics {
        id: stats.id,
        backend: stats.backend,
        device: stats.device,
        hardware_decoding: stats.hardware_decoding,
        fallback_reason: stats.fallback_reason,
        waiting_for_keyframe: stats.waiting_for_keyframe,
        failed: stats.failed,
        restarts: stats.restarts,
        inputs: stats.inputs,
        decoded: stats.decoded,
        outputs: stats.outputs,
        dropped: stats.dropped,
        decode_failures: stats.decode_failures,
        export_failures: stats.export_failures,
        preparation_failures: stats.preparation_failures,
        live_leases: stats.live_leases,
        live_fds: stats.live_fds,
        live_bytes: stats.live_bytes,
    }
}

fn project_presentation_diagnostics(
    stats: tungstn_media::VideoPresentationDiagnostics,
) -> tungstn_ipc_types::VoipVideoPresentationDiagnostics {
    tungstn_ipc_types::VoipVideoPresentationDiagnostics {
        preparation_path: stats.preparation_path,
        import_device: stats.import_device,
        failure: stats.failure,
        arrivals: stats.arrivals,
        submitted: stats.submitted,
        dropped: stats.dropped,
        preparation_failures: stats.preparation_failures,
        import_failures: stats.import_failures,
        transport_failures: stats.transport_failures,
        live_leases: stats.live_leases,
        live_fds: stats.live_fds,
        live_bytes: stats.live_bytes,
    }
}

fn project_receive_diagnostics(
    stats: tungstn_media::VideoReceiveDiagnostics,
) -> tungstn_ipc_types::VoipVideoReceiveDiagnostics {
    tungstn_ipc_types::VoipVideoReceiveDiagnostics {
        decoder: stats.decoder.map(project_decoder_diagnostics),
        presentation: project_presentation_diagnostics(stats.presentation),
    }
}

#[cfg(test)]
mod tests {
    use tungstn_ipc_types::{
        VoipAudioSessionConfig, VoipScreenAudioSourceKind, VoipScreenCaptureSourceKind,
        VoipVideoCodec,
    };
    use tungstn_media::{
        AudioDeviceId, AudioDeviceSelection, MediaSessionId, MediaSessionLifecycle,
        MediaSessionSnapshot, ScreenAudioCandidate, ScreenAudioSourceId, ScreenAudioSourceKind,
        SessionGeneration, VideoCodec,
    };
    use tungstn_media_worker_protocol::{
        CaptureSourceTypes, VideoCodecSet, WorkerMediaCapabilities, WorkerScreenCaptureBackend,
    };

    use super::{
        MediaSnapshotOverlay, audio_config_from_ipc, project_media_snapshot,
        project_media_snapshot_with_overlay, project_screen_audio_candidate,
        project_screen_share_capabilities,
    };

    #[test]
    fn audio_config_distinguishes_system_default_from_explicit_devices() {
        let config = VoipAudioSessionConfig {
            input_device_id: Some("microphone".to_owned()),
            ..VoipAudioSessionConfig::default()
        };

        let projected = audio_config_from_ipc(&config).expect("valid audio config");
        assert_eq!(
            projected.input(),
            &AudioDeviceSelection::Device(
                AudioDeviceId::new("microphone").expect("valid device ID")
            )
        );
        assert_eq!(projected.output(), &AudioDeviceSelection::SystemDefault);
    }

    #[test]
    fn screen_share_projection_preserves_optional_macos_timing_and_rate_units() {
        use tungstn_media::{
            ScreenShareCaptureBackend, ScreenShareMacosMetrics, ScreenShareMemoryPath,
            ScreenShareRuntimeSnapshot, ScreenShareStageTiming, VideoAccelerationKind,
            VideoCodecImplementationId, VideoResolution,
        };
        let snapshot = ScreenShareRuntimeSnapshot::new(
            ScreenShareCaptureBackend::MacScreenCaptureKit,
            ScreenShareMemoryPath::NativeSurface,
            VideoCodecImplementationId::new("hardware-test").expect("encoder ID"),
            VideoCodec::H264,
            VideoAccelerationKind::Hardware,
            VideoResolution::new(1728, 1116).expect("resolution"),
            60,
        )
        .expect("runtime");
        assert!(
            super::project_screen_share(&snapshot)
                .macos_metrics
                .is_none()
        );
        let timing = ScreenShareStageTiming {
            samples: 60,
            total_us: 120_000,
            max_us: 5_000,
            over_budget: 0,
        };
        let snapshot = snapshot.with_macos_metrics(Some(ScreenShareMacosMetrics {
            elapsed_us: 1_000_000,
            complete_frames: 60,
            idle_frames: 3,
            applied_fps_millihertz: 59_940,
            capture_queue_depth: 5,
            unavailable_display_time_frames: 7,
            source_interval: timing,
            callback_interval: timing,
            display_to_callback: timing,
            capture_lock_wait: timing,
            surface_transfer: timing,
            encode_completion: timing,
            ..ScreenShareMacosMetrics::default()
        }));
        let projected = super::project_screen_share(&snapshot);
        let macos = projected.macos_metrics.expect("platform metrics");
        assert_eq!(macos.applied_fps_millihertz, 59_940);
        assert_eq!(macos.capture_queue_depth, 5);
        assert_eq!(macos.unavailable_display_time_frames, 7);
        assert_eq!(macos.source_interval, super::project_stage_timing(timing));
        assert_eq!(macos.callback_interval, super::project_stage_timing(timing));
        assert_eq!(
            macos.display_to_callback,
            super::project_stage_timing(timing)
        );
        assert_eq!(macos.capture_lock_wait, super::project_stage_timing(timing));
        assert_eq!(
            (macos.complete_frames, macos.idle_frames, macos.elapsed_us),
            (60, 3, 1_000_000)
        );
        assert_eq!(macos.surface_transfer, super::project_stage_timing(timing));
        assert_eq!(macos.encode_completion, super::project_stage_timing(timing));
        assert_eq!(macos.capture_callback.samples, 0);
        assert_eq!(
            projected.memory_path,
            tungstn_ipc_types::VoipScreenCaptureMemoryPath::NativeSurface
        );
    }

    #[test]
    fn snapshot_projection_preserves_ordering_metadata() {
        let snapshot = MediaSessionSnapshot::new(
            MediaSessionId::new("session").expect("valid session ID"),
            SessionGeneration::INITIAL,
            7,
            MediaSessionLifecycle::Reconnecting,
        )
        .with_can_publish_data(false);

        let projected = project_media_snapshot(&snapshot);
        assert_eq!(projected.session_id, "session");
        assert_eq!(projected.generation, 1);
        assert_eq!(projected.revision, 7);
        assert!(!projected.can_publish_data);
        assert_eq!(
            projected.soundboard_policy,
            tungstn_ipc_types::RoomSoundboardPolicy::default()
        );

        let custom_policy = tungstn_ipc_types::RoomSoundboardPolicy {
            version: 1,
            enabled: false,
            allow_external_sounds: false,
            play_power_level: 50,
        };
        let projected_custom = project_media_snapshot_with_overlay(
            &snapshot,
            MediaSnapshotOverlay {
                soundboard_policy: custom_policy,
                initial_key_share_completed: true,
                has_non_msc4577_peers: true,
            },
        );
        assert!(!projected_custom.can_publish_data);
        assert_eq!(projected_custom.soundboard_policy, custom_policy);
        assert!(projected_custom.initial_key_share_completed);
        assert!(projected_custom.has_non_msc4577_peers);
    }

    #[test]
    fn screen_audio_projection_preserves_opaque_selection_metadata() {
        let candidate = ScreenAudioCandidate::new(
            ScreenAudioSourceId::new("pw-4-opaque").expect("valid source ID"),
            ScreenAudioSourceKind::Application,
            "Game",
        )
        .expect("valid candidate")
        .with_detail(Some("Game audio".into()))
        .with_suggestion("game audio stream");

        let projected = project_screen_audio_candidate(&candidate);
        assert_eq!(projected.id, "pw-4-opaque");
        assert_eq!(projected.kind, VoipScreenAudioSourceKind::Application);
        assert_eq!(projected.label, "Game");
        assert_eq!(projected.detail.as_deref(), Some("Game audio"));
        assert!(projected.suggested);
        assert!(projected.available);
    }

    #[test]
    fn native_capability_projection_does_not_advertise_detected_av1_as_publishable() {
        let capabilities = WorkerMediaCapabilities::new(
            WorkerScreenCaptureBackend::LinuxPortalPipeWire,
            Some(5),
            Some(CaptureSourceTypes::MONITOR_AND_WINDOW),
            VideoCodecSet::from_codecs([VideoCodec::H264, VideoCodec::Av1]),
            VideoCodecSet::from_codecs([VideoCodec::H264]),
            VideoCodecSet::EMPTY,
            true,
        )
        .expect("consistent native capability snapshot");

        let projected = project_screen_share_capabilities(capabilities);
        assert_eq!(
            projected.source_types,
            [
                VoipScreenCaptureSourceKind::Monitor,
                VoipScreenCaptureSourceKind::Window,
            ]
        );
        assert_eq!(
            projected.detected_hardware_codecs,
            [VoipVideoCodec::H264, VoipVideoCodec::Av1]
        );
        assert_eq!(
            projected.publishable_hardware_codecs,
            [VoipVideoCodec::H264]
        );
        assert!(projected.hardware_zero_copy_eligible);
        assert!(projected.e2ee_supported);
        assert!(projected.unavailable_reason.is_none());
    }
}

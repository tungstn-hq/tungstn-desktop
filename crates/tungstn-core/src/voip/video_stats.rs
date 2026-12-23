//! Projection of LiveKit/libwebrtc video statistics into portable media contracts.

use std::time::{SystemTime, UNIX_EPOCH};

use livekit::{
    prelude::{LocalTrack, RemoteVideoTrack},
    webrtc::stats::{CodecStats, QualityLimitationReason, RtcStats},
};
use tungstn_media::{JitterBufferMinimumDelayState, VideoStreamDirection, VideoStreamStats};

use super::media_session::MediaSessionError;

enum VideoStatsTrack {
    Local(LocalTrack),
    Remote(RemoteVideoTrack),
}

struct IncomingVideoDiagnostics {
    configured_minimum_delay_micros: Option<u64>,
    minimum_delay_state: JitterBufferMinimumDelayState,
    mid: Option<String>,
    receiver_id: Option<String>,
}

impl IncomingVideoDiagnostics {
    fn from_track(track: &RemoteVideoTrack) -> Self {
        let configured_minimum_delay_micros = track
            .jitter_buffer_minimum_delay()
            .map(|delay| delay.as_micros().min(u128::from(u64::MAX)) as u64);
        let minimum_delay_state = match track.jitter_buffer_minimum_delay_state() {
            livekit::prelude::JitterBufferMinimumDelayState::NotConfigured => {
                JitterBufferMinimumDelayState::NotConfigured
            }
            livekit::prelude::JitterBufferMinimumDelayState::Deferred => {
                JitterBufferMinimumDelayState::Deferred
            }
            livekit::prelude::JitterBufferMinimumDelayState::Requested => {
                JitterBufferMinimumDelayState::Requested
            }
            livekit::prelude::JitterBufferMinimumDelayState::Unavailable => {
                JitterBufferMinimumDelayState::Unavailable
            }
        };
        Self {
            configured_minimum_delay_micros,
            minimum_delay_state,
            mid: track.receiver_mid(),
            receiver_id: track.receiver_id(),
        }
    }
}

pub(super) struct VideoStatsSource {
    direction: VideoStreamDirection,
    track: VideoStatsTrack,
    #[cfg(any(target_os = "linux", target_os = "windows"))]
    presentation: Option<super::remote_video_telemetry::PresentationTelemetry>,
}

impl VideoStatsSource {
    pub(super) fn local(track: LocalTrack) -> Self {
        Self {
            #[cfg(any(target_os = "linux", target_os = "windows"))]
            presentation: None,
            direction: VideoStreamDirection::Outgoing,
            track: VideoStatsTrack::Local(track),
        }
    }

    pub(super) fn remote(track: RemoteVideoTrack) -> Self {
        Self {
            #[cfg(any(target_os = "linux", target_os = "windows"))]
            presentation: None,
            direction: VideoStreamDirection::Incoming,
            track: VideoStatsTrack::Remote(track),
        }
    }

    #[cfg(any(target_os = "linux", target_os = "windows"))]
    pub(super) fn with_presentation(
        mut self,
        presentation: super::remote_video_telemetry::PresentationTelemetry,
    ) -> Self {
        self.presentation = Some(presentation);
        self
    }

    pub(super) async fn collect(self) -> Result<Option<VideoStreamStats>, MediaSessionError> {
        let (stats, incoming_diagnostics) = match self.track {
            VideoStatsTrack::Local(track) => (track.get_stats().await, None),
            VideoStatsTrack::Remote(track) => {
                let diagnostics = IncomingVideoDiagnostics::from_track(&track);
                (track.get_stats().await, Some(diagnostics))
            }
        };
        let stats = stats.map_err(|error| MediaSessionError::VideoStats(error.to_string()))?;
        let projected = project_video_stats(&stats, self.direction, incoming_diagnostics.as_ref());
        #[cfg(any(target_os = "linux", target_os = "windows"))]
        let projected = projected.map(|mut stats| {
            if let Some(presentation) = self.presentation {
                stats.native_receive = Some(Box::new(tungstn_media::VideoReceiveDiagnostics {
                    decoder: stats
                        .implementation
                        .as_deref()
                        .and_then(super::remote_video_diagnostics::decoder_snapshot),
                    presentation: presentation.snapshot(),
                }));
            }
            stats
        });
        Ok(projected)
    }
}

fn project_video_stats(
    stats: &[RtcStats],
    direction: VideoStreamDirection,
    incoming_diagnostics: Option<&IncomingVideoDiagnostics>,
) -> Option<VideoStreamStats> {
    let sampled_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX);

    match direction {
        VideoStreamDirection::Incoming => {
            project_incoming(stats, sampled_at_ms, incoming_diagnostics)
        }
        VideoStreamDirection::Outgoing => project_outgoing(stats, sampled_at_ms),
    }
}

fn project_incoming(
    stats: &[RtcStats],
    sampled_at_ms: u64,
    diagnostics: Option<&IncomingVideoDiagnostics>,
) -> Option<VideoStreamStats> {
    let incoming = stats
        .iter()
        .filter_map(|stat| match stat {
            RtcStats::InboundRtp(inbound) if inbound.stream.kind == "video" => Some(inbound),
            _ => None,
        })
        .collect::<Vec<_>>();
    let receiver_id = diagnostics.and_then(|diagnostics| diagnostics.receiver_id.as_deref());
    let inbound = if let Some(receiver_id) = receiver_id {
        incoming
            .iter()
            .copied()
            .find(|inbound| inbound.inbound.receiver_id == receiver_id)
            .or(match incoming.as_slice() {
                [inbound] if inbound.inbound.receiver_id.is_empty() => Some(*inbound),
                _ => None,
            })
    } else {
        incoming.iter().copied().max_by_key(|inbound| {
            u64::from(inbound.inbound.frame_width)
                .saturating_mul(u64::from(inbound.inbound.frame_height))
                .saturating_mul(1_000_000)
                .saturating_add(inbound.inbound.bytes_received)
        })
    }?;
    let codec = find_codec(stats, &inbound.stream.codec_id);
    let emitted_count = (inbound.inbound.jitter_buffer_emitted_count > 0)
        .then_some(inbound.inbound.jitter_buffer_emitted_count);
    let transport = stats.iter().find_map(|stat| match stat {
        RtcStats::Transport(transport) if transport.rtc.id == inbound.stream.transport_id => {
            Some(transport)
        }
        _ => None,
    });
    let candidate_pair_id = transport
        .map(|transport| transport.transport.selected_candidate_pair_id.as_str())
        .filter(|id| !id.is_empty());
    let candidate_pair = candidate_pair_id.and_then(|candidate_pair_id| {
        stats.iter().find_map(|stat| match stat {
            RtcStats::CandidatePair(pair) if pair.rtc.id == candidate_pair_id => Some(pair),
            _ => None,
        })
    });
    Some(VideoStreamStats {
        direction: VideoStreamDirection::Incoming,
        sampled_at_ms,
        mime_type: codec_mime_type(codec),
        payload_type: codec.map(|codec| codec.codec.payload_type),
        receiver_id: nonempty(&inbound.inbound.receiver_id).or_else(|| receiver_id.map(Into::into)),
        mid: nonempty(&inbound.inbound.mid).or_else(|| {
            diagnostics
                .and_then(|diagnostics| diagnostics.mid.as_deref())
                .map(Into::into)
        }),
        ssrc: Some(inbound.stream.ssrc),
        implementation: nonempty(&inbound.inbound.decoder_implementation),
        power_efficient: inbound.inbound.power_efficient_decoder,
        frame_width: inbound.inbound.frame_width,
        frame_height: inbound.inbound.frame_height,
        frames_per_second_millihertz: scaled_u32(inbound.inbound.frames_per_second, 1_000.0),
        bytes: inbound.inbound.bytes_received,
        packets: inbound.received.packets_received,
        packets_lost: Some(inbound.received.packets_lost),
        frames_received: Some(inbound.inbound.frames_received),
        frames_decoded: Some(u64::from(inbound.inbound.frames_decoded)),
        frames_rendered: Some(u64::from(inbound.inbound.frames_rendered)),
        frames_dropped: Some(u64::from(inbound.inbound.frames_dropped)),
        frames_sent: None,
        frames_encoded: None,
        key_frames: u64::from(inbound.inbound.key_frames_decoded),
        qp_sum: inbound.inbound.qp_sum,
        jitter_micros: scaled_u64_option(inbound.received.jitter, 1_000_000.0),
        jitter_buffer_delay_micros: emitted_count
            .and_then(|_| scaled_u64_option(inbound.inbound.jitter_buffer_delay, 1_000_000.0)),
        jitter_buffer_target_delay_micros: emitted_count.and_then(|_| {
            scaled_u64_option(inbound.inbound.jitter_buffer_target_delay, 1_000_000.0)
        }),
        jitter_buffer_minimum_delay_micros: emitted_count.and_then(|_| {
            scaled_u64_option(inbound.inbound.jitter_buffer_minimum_delay, 1_000_000.0)
        }),
        jitter_buffer_emitted_count: emitted_count,
        configured_jitter_buffer_minimum_delay_micros: diagnostics
            .and_then(|diagnostics| diagnostics.configured_minimum_delay_micros),
        jitter_buffer_minimum_delay_state: diagnostics.map_or(
            JitterBufferMinimumDelayState::NotConfigured,
            |diagnostics| diagnostics.minimum_delay_state,
        ),
        total_inter_frame_delay_micros: scaled_u64_option(
            inbound.inbound.total_inter_frame_delay,
            1_000_000.0,
        ),
        total_decode_time_micros: scaled_u64_option(inbound.inbound.total_decode_time, 1_000_000.0),
        packets_discarded: Some(inbound.inbound.packets_discarded),
        retransmitted_packets_received: Some(inbound.inbound.retransmitted_packets_received),
        nack_count: u64::from(inbound.inbound.nack_count),
        fir_count: u64::from(inbound.inbound.fir_count),
        pli_count: u64::from(inbound.inbound.pli_count),
        target_bitrate_bps: None,
        round_trip_time_micros: None,
        fraction_lost_ppm: None,
        available_incoming_bitrate_bps: candidate_pair.and_then(|pair| {
            scaled_u64_option(pair.candidate_pair.available_incoming_bitrate, 1.0)
        }),
        candidate_pair_id: candidate_pair_id.map(Into::into),
        local_candidate_id: candidate_pair
            .and_then(|pair| nonempty(&pair.candidate_pair.local_candidate_id)),
        remote_candidate_id: candidate_pair
            .and_then(|pair| nonempty(&pair.candidate_pair.remote_candidate_id)),
        quality_limitation_reason: None,
        native_receive: None,
        scalability_mode: None,
    })
}

fn project_outgoing(stats: &[RtcStats], sampled_at_ms: u64) -> Option<VideoStreamStats> {
    let outbound = stats
        .iter()
        .filter_map(|stat| match stat {
            RtcStats::OutboundRtp(outbound) if outbound.stream.kind == "video" => Some(outbound),
            _ => None,
        })
        .max_by_key(|outbound| {
            u64::from(outbound.outbound.frame_width)
                .saturating_mul(u64::from(outbound.outbound.frame_height))
                .saturating_mul(1_000_000)
                .saturating_add(outbound.sent.bytes_sent)
        })?;
    let codec = find_codec(stats, &outbound.stream.codec_id);
    let remote = stats.iter().find_map(|stat| match stat {
        RtcStats::RemoteInboundRtp(remote) if remote.remote_inbound.local_id == outbound.rtc.id => {
            Some(remote)
        }
        _ => None,
    });
    Some(VideoStreamStats {
        direction: VideoStreamDirection::Outgoing,
        sampled_at_ms,
        mime_type: codec_mime_type(codec),
        payload_type: codec.map(|codec| codec.codec.payload_type),
        receiver_id: None,
        mid: None,
        ssrc: Some(outbound.stream.ssrc),
        implementation: nonempty(&outbound.outbound.encoder_implementation),
        power_efficient: Some(outbound.outbound.power_efficient_encoder),
        frame_width: outbound.outbound.frame_width,
        frame_height: outbound.outbound.frame_height,
        frames_per_second_millihertz: scaled_u32(outbound.outbound.frames_per_second, 1_000.0),
        bytes: outbound.sent.bytes_sent,
        packets: outbound.sent.packets_sent,
        packets_lost: remote.map(|remote| remote.received.packets_lost),
        frames_received: None,
        frames_decoded: None,
        frames_rendered: None,
        frames_dropped: None,
        frames_sent: Some(u64::from(outbound.outbound.frames_sent)),
        frames_encoded: Some(u64::from(outbound.outbound.frames_encoded)),
        key_frames: u64::from(outbound.outbound.key_frames_encoded),
        qp_sum: outbound.outbound.qp_sum,
        jitter_micros: remote
            .and_then(|remote| scaled_u64_option(remote.received.jitter, 1_000_000.0)),
        jitter_buffer_delay_micros: None,
        jitter_buffer_target_delay_micros: None,
        jitter_buffer_minimum_delay_micros: None,
        jitter_buffer_emitted_count: None,
        configured_jitter_buffer_minimum_delay_micros: None,
        jitter_buffer_minimum_delay_state: JitterBufferMinimumDelayState::NotConfigured,
        total_inter_frame_delay_micros: None,
        total_decode_time_micros: None,
        packets_discarded: None,
        retransmitted_packets_received: None,
        nack_count: u64::from(outbound.outbound.nack_count),
        fir_count: u64::from(outbound.outbound.fir_count),
        pli_count: u64::from(outbound.outbound.pli_count),
        target_bitrate_bps: scaled_u64_option(outbound.outbound.target_bitrate, 1.0),
        round_trip_time_micros: remote.and_then(|remote| {
            scaled_u64_option(remote.remote_inbound.round_trip_time, 1_000_000.0)
        }),
        fraction_lost_ppm: remote
            .map(|remote| scaled_u32(remote.remote_inbound.fraction_lost, 1_000_000.0)),
        available_incoming_bitrate_bps: None,
        candidate_pair_id: None,
        local_candidate_id: None,
        remote_candidate_id: None,
        quality_limitation_reason: quality_limitation(outbound.outbound.quality_limitation_reason),
        native_receive: None,
        scalability_mode: nonempty(&outbound.outbound.scalibility_mode),
    })
}

fn find_codec<'a>(stats: &'a [RtcStats], codec_id: &str) -> Option<&'a CodecStats> {
    stats.iter().find_map(|stat| match stat {
        RtcStats::Codec(codec) if codec.rtc.id == codec_id => Some(codec),
        _ => None,
    })
}

fn codec_mime_type(codec: Option<&CodecStats>) -> Box<str> {
    codec.map_or_else(
        || "video/unknown".into(),
        |codec| codec.codec.mime_type.clone().into(),
    )
}

fn quality_limitation(reason: QualityLimitationReason) -> Option<Box<str>> {
    match reason {
        QualityLimitationReason::None => None,
        QualityLimitationReason::Cpu => Some("cpu".into()),
        QualityLimitationReason::Bandwidth => Some("bandwidth".into()),
        QualityLimitationReason::Other => Some("other".into()),
    }
}

fn nonempty(value: &str) -> Option<Box<str>> {
    (!value.is_empty()).then(|| value.into())
}

fn scaled_u64_option(value: f64, scale: f64) -> Option<u64> {
    (value.is_finite() && value >= 0.0)
        .then(|| (value * scale).round().clamp(0.0, u64::MAX as f64) as u64)
}

fn scaled_u32(value: f64, scale: f64) -> u32 {
    scaled_u64_option(value, scale)
        .unwrap_or_default()
        .min(u64::from(u32::MAX)) as u32
}

#[cfg(test)]
mod tests {
    use livekit::webrtc::stats::{CodecStats, InboundRtpStats, OutboundRtpStats, RtcStats};
    use tungstn_media::{JitterBufferMinimumDelayState, VideoStreamDirection};

    use super::{IncomingVideoDiagnostics, project_video_stats};

    #[test]
    fn outgoing_sample_keeps_transport_counters() {
        let mut codec = CodecStats::default();
        codec.rtc.id = "codec".to_owned();
        codec.codec.mime_type = "video/AV1".to_owned();
        codec.codec.payload_type = 45;
        let mut outbound = OutboundRtpStats::default();
        outbound.rtc.id = "outbound".to_owned();
        outbound.stream.kind = "video".to_owned();
        outbound.stream.codec_id = "codec".to_owned();
        outbound.sent.bytes_sent = 1_250_000;
        outbound.sent.packets_sent = 900;
        outbound.outbound.frame_width = 2_560;
        outbound.outbound.frame_height = 1_440;
        outbound.outbound.frames_per_second = 59.94;
        outbound.outbound.frames_encoded = 120;
        outbound.outbound.frames_sent = 119;
        outbound.outbound.encoder_implementation = "external".to_owned();

        let stats = project_video_stats(
            &[RtcStats::Codec(codec), RtcStats::OutboundRtp(outbound)],
            VideoStreamDirection::Outgoing,
            None,
        )
        .expect("outbound video sample");

        assert_eq!(&*stats.mime_type, "video/AV1");
        assert_eq!(stats.payload_type, Some(45));
        assert_eq!(stats.frames_per_second_millihertz, 59_940);
        assert_eq!(stats.bytes, 1_250_000);
        assert_eq!(stats.frames_encoded, Some(120));
        assert_eq!(stats.frames_sent, Some(119));
    }

    #[test]
    fn incoming_sample_preserves_measured_and_unknown_decoder_acceleration() {
        for measured in [None, Some(false), Some(true)] {
            let mut inbound = InboundRtpStats::default();
            inbound.stream.kind = "video".to_owned();
            inbound.inbound.decoder_implementation = "VideoToolbox".to_owned();
            inbound.inbound.power_efficient_decoder = measured;
            let stats = project_video_stats(
                &[RtcStats::InboundRtp(inbound)],
                VideoStreamDirection::Incoming,
                None,
            )
            .expect("inbound video sample");
            assert_eq!(stats.implementation.as_deref(), Some("VideoToolbox"));
            assert_eq!(stats.power_efficient, measured);
        }
    }

    #[test]
    fn incoming_sample_preserves_missing_jitter_counters() {
        let mut inbound = InboundRtpStats::default();
        inbound.stream.kind = "video".to_owned();
        inbound.inbound.frame_width = 1_920;
        inbound.inbound.frame_height = 1_080;

        let stats = project_video_stats(
            &[RtcStats::InboundRtp(inbound)],
            VideoStreamDirection::Incoming,
            None,
        )
        .expect("inbound video sample");

        assert_eq!(stats.jitter_buffer_emitted_count, None);
        assert_eq!(stats.jitter_buffer_delay_micros, None);
        assert_eq!(stats.jitter_buffer_target_delay_micros, None);
        assert_eq!(stats.jitter_buffer_minimum_delay_micros, None);
    }

    #[test]
    fn incoming_sample_waits_for_first_video_report() {
        let diagnostics = IncomingVideoDiagnostics {
            configured_minimum_delay_micros: None,
            minimum_delay_state: JitterBufferMinimumDelayState::NotConfigured,
            mid: None,
            receiver_id: Some("receiver-a".to_owned()),
        };
        let mut audio = InboundRtpStats::default();
        audio.stream.kind = "audio".to_owned();
        audio.inbound.receiver_id = "receiver-a".to_owned();

        for reports in [
            vec![],
            vec![
                RtcStats::Codec(CodecStats::default()),
                RtcStats::InboundRtp(audio),
            ],
        ] {
            for incoming_diagnostics in [Some(&diagnostics), None] {
                assert!(
                    project_video_stats(
                        &reports,
                        VideoStreamDirection::Incoming,
                        incoming_diagnostics,
                    )
                    .is_none()
                );
            }
        }

        let mut inbound = InboundRtpStats::default();
        inbound.stream.kind = "video".to_owned();
        inbound.inbound.receiver_id = "receiver-a".to_owned();
        let stats = project_video_stats(
            &[RtcStats::InboundRtp(inbound)],
            VideoStreamDirection::Incoming,
            Some(&diagnostics),
        )
        .expect("video statistics become available on a later poll");

        assert_eq!(stats.receiver_id.as_deref(), Some("receiver-a"));
    }

    #[test]
    fn incoming_sample_accepts_a_single_report_without_receiver_id() {
        let mut inbound = InboundRtpStats::default();
        inbound.stream.kind = "video".to_owned();
        inbound.stream.ssrc = 22;
        let diagnostics = IncomingVideoDiagnostics {
            configured_minimum_delay_micros: None,
            minimum_delay_state: JitterBufferMinimumDelayState::NotConfigured,
            mid: Some("3".to_owned()),
            receiver_id: Some("receiver-b".to_owned()),
        };

        let stats = project_video_stats(
            &[RtcStats::InboundRtp(inbound)],
            VideoStreamDirection::Incoming,
            Some(&diagnostics),
        )
        .expect("an unambiguous report can omit the receiver ID");

        assert_eq!(stats.receiver_id.as_deref(), Some("receiver-b"));
        assert_eq!(stats.mid.as_deref(), Some("3"));
        assert_eq!(stats.ssrc, Some(22));
    }

    #[test]
    fn incoming_sample_rejects_ambiguous_reports_without_receiver_ids() {
        let reports = [11, 22].map(|ssrc| {
            let mut inbound = InboundRtpStats::default();
            inbound.stream.kind = "video".to_owned();
            inbound.stream.ssrc = ssrc;
            RtcStats::InboundRtp(inbound)
        });
        let diagnostics = IncomingVideoDiagnostics {
            configured_minimum_delay_micros: None,
            minimum_delay_state: JitterBufferMinimumDelayState::NotConfigured,
            mid: None,
            receiver_id: Some("receiver-b".to_owned()),
        };

        assert!(
            project_video_stats(&reports, VideoStreamDirection::Incoming, Some(&diagnostics))
                .is_none()
        );
    }

    #[test]
    fn incoming_sample_selects_the_configured_receiver() {
        let mut larger_unrelated = InboundRtpStats::default();
        larger_unrelated.stream.kind = "video".to_owned();
        larger_unrelated.stream.ssrc = 11;
        larger_unrelated.inbound.receiver_id = "receiver-a".to_owned();
        larger_unrelated.inbound.frame_width = 3_840;
        larger_unrelated.inbound.frame_height = 2_160;

        let mut expected = InboundRtpStats::default();
        expected.stream.kind = "video".to_owned();
        expected.stream.ssrc = 22;
        expected.inbound.receiver_id = "receiver-b".to_owned();
        expected.inbound.mid = "3".to_owned();
        expected.inbound.frame_width = 1_920;
        expected.inbound.frame_height = 1_080;
        expected.inbound.jitter_buffer_emitted_count = 10;
        expected.inbound.jitter_buffer_target_delay = 1.5;
        expected.inbound.jitter_buffer_minimum_delay = 0.4;
        let diagnostics = IncomingVideoDiagnostics {
            configured_minimum_delay_micros: Some(150_000),
            minimum_delay_state: JitterBufferMinimumDelayState::Requested,
            mid: Some("3".to_owned()),
            receiver_id: Some("receiver-b".to_owned()),
        };

        let stats = project_video_stats(
            &[
                RtcStats::InboundRtp(larger_unrelated),
                RtcStats::InboundRtp(expected),
            ],
            VideoStreamDirection::Incoming,
            Some(&diagnostics),
        )
        .expect("configured inbound video sample");

        assert_eq!(stats.receiver_id.as_deref(), Some("receiver-b"));
        assert_eq!(stats.mid.as_deref(), Some("3"));
        assert_eq!(stats.ssrc, Some(22));
        assert_eq!(stats.jitter_buffer_target_delay_micros, Some(1_500_000));
        assert_eq!(stats.jitter_buffer_minimum_delay_micros, Some(400_000));
        assert_eq!(
            stats.configured_jitter_buffer_minimum_delay_micros,
            Some(150_000)
        );
    }

    #[test]
    fn incoming_sample_never_substitutes_another_receiver() {
        let mut inbound = InboundRtpStats::default();
        inbound.stream.kind = "video".to_owned();
        inbound.inbound.receiver_id = "receiver-a".to_owned();
        let diagnostics = IncomingVideoDiagnostics {
            configured_minimum_delay_micros: Some(150_000),
            minimum_delay_state: JitterBufferMinimumDelayState::Requested,
            mid: None,
            receiver_id: Some("receiver-b".to_owned()),
        };

        assert!(
            project_video_stats(
                &[RtcStats::InboundRtp(inbound)],
                VideoStreamDirection::Incoming,
                Some(&diagnostics),
            )
            .is_none()
        );
    }
}

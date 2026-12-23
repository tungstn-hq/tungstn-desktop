//! Projection of LiveKit/libwebrtc room statistics into voice connection telemetry.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use livekit::{prelude::Room, rtc_engine::SessionStats, webrtc::stats::RtcStats};
#[cfg(test)]
use tokio::sync::Notify;

use super::media_session::MediaSessionError;

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub(super) struct VoiceConnectionStats {
    pub(super) latency_ms: Option<u32>,
    pub(super) packet_loss_percent: Option<f64>,
}

pub(super) enum ConnectionStatsSource {
    LiveKit(Arc<Room>),
    #[cfg(test)]
    Fixed {
        stats: VoiceConnectionStats,
        gate: Option<TestConnectionStatsGate>,
    },
}

#[cfg(test)]
#[derive(Clone, Default)]
pub(super) struct TestConnectionStatsGate {
    started: Arc<Notify>,
    release: Arc<Notify>,
}

#[cfg(test)]
impl TestConnectionStatsGate {
    pub(super) async fn wait_until_started(&self) {
        self.started.notified().await;
    }

    pub(super) fn release(&self) {
        self.release.notify_one();
    }
}

impl ConnectionStatsSource {
    pub(super) fn livekit(room: Arc<Room>) -> Self {
        Self::LiveKit(room)
    }

    #[cfg(test)]
    pub(super) fn fixed(
        stats: VoiceConnectionStats,
        gate: Option<TestConnectionStatsGate>,
    ) -> Self {
        Self::Fixed { stats, gate }
    }

    pub(super) async fn collect(self) -> Result<VoiceConnectionStats, MediaSessionError> {
        match self {
            Self::LiveKit(room) => room
                .get_stats()
                .await
                .map(|stats| project_connection_stats(&stats))
                .map_err(|error| MediaSessionError::ConnectionStats(error.to_string())),
            #[cfg(test)]
            Self::Fixed { stats, gate } => {
                if let Some(gate) = gate {
                    gate.started.notify_one();
                    gate.release.notified().await;
                }
                Ok(stats)
            }
        }
    }
}

pub(super) fn project_connection_stats(stats: &SessionStats) -> VoiceConnectionStats {
    let reports = [
        stats.publisher_stats.as_slice(),
        stats.subscriber_stats.as_slice(),
    ];
    let latency_ms = reports
        .iter()
        .filter_map(|report| selected_transport_rtt_seconds(report))
        .map(seconds_to_milliseconds)
        .max();

    let mut packets_lost = 0_u128;
    let mut packets_total = 0_u128;
    for report in reports {
        let (report_lost, report_total) = audio_packet_totals(report);
        packets_lost = packets_lost.saturating_add(report_lost);
        packets_total = packets_total.saturating_add(report_total);
    }

    let packet_loss_percent = (packets_total > 0)
        .then(|| ((packets_lost as f64 / packets_total as f64) * 100.0).clamp(0.0, 100.0));

    VoiceConnectionStats {
        latency_ms,
        packet_loss_percent,
    }
}

fn selected_transport_rtt_seconds(stats: &[RtcStats]) -> Option<f64> {
    let selected_pair_ids = stats
        .iter()
        .filter_map(|stat| match stat {
            RtcStats::Transport(transport)
                if !transport.transport.selected_candidate_pair_id.is_empty() =>
            {
                Some(transport.transport.selected_candidate_pair_id.as_str())
            }
            _ => None,
        })
        .collect::<HashSet<_>>();

    stats
        .iter()
        .filter_map(|stat| match stat {
            RtcStats::CandidatePair(pair) if selected_pair_ids.contains(pair.rtc.id.as_str()) => {
                let seconds = pair.candidate_pair.current_round_trip_time;
                (seconds.is_finite() && seconds > 0.0).then_some(seconds)
            }
            _ => None,
        })
        .max_by(f64::total_cmp)
}

fn seconds_to_milliseconds(seconds: f64) -> u32 {
    let milliseconds = (seconds * 1_000.0).round();
    milliseconds.clamp(0.0, f64::from(u32::MAX)) as u32
}

fn audio_packet_totals(stats: &[RtcStats]) -> (u128, u128) {
    let outbound_by_remote_id = stats
        .iter()
        .filter_map(|stat| match stat {
            RtcStats::OutboundRtp(outbound)
                if outbound.stream.kind == "audio" && !outbound.outbound.remote_id.is_empty() =>
            {
                Some((
                    outbound.outbound.remote_id.as_str(),
                    outbound.sent.packets_sent,
                ))
            }
            _ => None,
        })
        .collect::<HashMap<_, _>>();

    let mut packets_lost = 0_u128;
    let mut packets_total = 0_u128;

    for stat in stats {
        match stat {
            RtcStats::InboundRtp(inbound) if inbound.stream.kind == "audio" => {
                let lost = nonnegative_lost_packets(inbound.received.packets_lost);
                let total = u128::from(inbound.received.packets_received).saturating_add(lost);
                add_packet_sample(&mut packets_lost, &mut packets_total, lost, total);
            }
            RtcStats::RemoteInboundRtp(remote) if remote.stream.kind == "audio" => {
                let Some(sent) = outbound_by_remote_id.get(remote.rtc.id.as_str()) else {
                    continue;
                };
                let lost = nonnegative_lost_packets(remote.received.packets_lost);
                add_packet_sample(
                    &mut packets_lost,
                    &mut packets_total,
                    lost,
                    u128::from(*sent),
                );
            }
            _ => {}
        }
    }

    (packets_lost, packets_total)
}

fn nonnegative_lost_packets(packets_lost: i64) -> u128 {
    u128::from(u64::try_from(packets_lost).unwrap_or(0))
}

fn add_packet_sample(packets_lost: &mut u128, packets_total: &mut u128, lost: u128, total: u128) {
    if total == 0 {
        return;
    }
    *packets_lost = packets_lost.saturating_add(lost);
    *packets_total = packets_total.saturating_add(total);
}

#[cfg(test)]
mod tests {
    use livekit::{
        rtc_engine::SessionStats,
        webrtc::stats::{
            CandidatePairStats, InboundRtpStats, OutboundRtpStats, RemoteInboundRtpStats, RtcStats,
            TransportStats, dictionaries,
        },
    };

    use super::{VoiceConnectionStats, project_connection_stats};

    fn rtc(id: &str) -> dictionaries::RtcStats {
        dictionaries::RtcStats {
            id: id.to_owned(),
            ..Default::default()
        }
    }

    fn stream(kind: &str) -> dictionaries::RtpStreamStats {
        dictionaries::RtpStreamStats {
            kind: kind.to_owned(),
            ..Default::default()
        }
    }

    fn transport(id: &str, pair_id: &str) -> RtcStats {
        RtcStats::Transport(TransportStats {
            rtc: rtc(id),
            transport: dictionaries::TransportStats {
                selected_candidate_pair_id: pair_id.to_owned(),
                ..Default::default()
            },
        })
    }

    fn candidate_pair(id: &str, rtt_seconds: f64) -> RtcStats {
        RtcStats::CandidatePair(CandidatePairStats {
            rtc: rtc(id),
            candidate_pair: dictionaries::CandidatePairStats {
                current_round_trip_time: rtt_seconds,
                ..Default::default()
            },
        })
    }

    fn inbound(id: &str, kind: &str, received: u64, lost: i64) -> RtcStats {
        RtcStats::InboundRtp(InboundRtpStats {
            rtc: rtc(id),
            stream: stream(kind),
            received: dictionaries::ReceivedRtpStreamStats {
                packets_received: received,
                packets_lost: lost,
                ..Default::default()
            },
            ..Default::default()
        })
    }

    fn outbound(id: &str, remote_id: &str, sent: u64) -> RtcStats {
        RtcStats::OutboundRtp(OutboundRtpStats {
            rtc: rtc(id),
            stream: stream("audio"),
            sent: dictionaries::SentRtpStreamStats {
                packets_sent: sent,
                ..Default::default()
            },
            outbound: dictionaries::OutboundRtpStreamStats {
                remote_id: remote_id.to_owned(),
                ..Default::default()
            },
        })
    }

    fn remote_inbound(id: &str, kind: &str, lost: i64) -> RtcStats {
        RtcStats::RemoteInboundRtp(RemoteInboundRtpStats {
            rtc: rtc(id),
            stream: stream(kind),
            received: dictionaries::ReceivedRtpStreamStats {
                packets_lost: lost,
                ..Default::default()
            },
            ..Default::default()
        })
    }

    #[test]
    fn empty_reports_are_unmeasured() {
        let stats = SessionStats {
            publisher_stats: Vec::new(),
            subscriber_stats: Vec::new(),
        };

        assert_eq!(
            project_connection_stats(&stats),
            VoiceConnectionStats::default()
        );
    }

    #[test]
    fn selects_the_worst_active_transport_rtt_across_split_connections() {
        let stats = SessionStats {
            publisher_stats: vec![
                transport("pub", "pub-pair"),
                candidate_pair("pub-pair", 0.025),
            ],
            subscriber_stats: vec![
                transport("sub", "sub-pair"),
                candidate_pair("sub-pair", 0.0804),
                candidate_pair("not-selected", 4.0),
            ],
        };

        assert_eq!(project_connection_stats(&stats).latency_ms, Some(80));
    }

    #[test]
    fn projects_single_connection_rtt_and_inbound_only_audio_loss() {
        let stats = SessionStats {
            publisher_stats: vec![
                transport("pub", "pub-pair"),
                candidate_pair("pub-pair", 0.030),
                inbound("audio-in", "audio", 90, 10),
            ],
            subscriber_stats: Vec::new(),
        };

        assert_eq!(
            project_connection_stats(&stats),
            VoiceConnectionStats {
                latency_ms: Some(30),
                packet_loss_percent: Some(10.0),
            }
        );
    }

    #[test]
    fn rejects_missing_nonpositive_and_nonfinite_rtt_values() {
        let stats = SessionStats {
            publisher_stats: vec![transport("pub", "missing")],
            subscriber_stats: vec![
                transport("sub-a", "zero"),
                candidate_pair("zero", 0.0),
                transport("sub-b", "nan"),
                candidate_pair("nan", f64::NAN),
            ],
        };

        assert_eq!(project_connection_stats(&stats).latency_ms, None);
    }

    #[test]
    fn aggregates_audio_loss_and_correlates_outbound_reports_once() {
        let stats = SessionStats {
            publisher_stats: vec![
                inbound("audio-in", "audio", 95, 5),
                inbound("negative-loss", "audio", 100, -2),
                inbound("video-in", "video", 1, 99),
                remote_inbound("remote-audio", "audio", 10),
                outbound("outbound-audio", "remote-audio", 200),
            ],
            subscriber_stats: Vec::new(),
        };

        assert_eq!(
            project_connection_stats(&stats).packet_loss_percent,
            Some(3.75)
        );
    }

    #[test]
    fn ignores_unpaired_remote_reports_and_clamps_impossible_loss() {
        let stats = SessionStats {
            publisher_stats: vec![
                remote_inbound("unpaired", "audio", 10),
                remote_inbound("paired", "audio", 200),
                outbound("outbound", "paired", 100),
            ],
            subscriber_stats: Vec::new(),
        };

        assert_eq!(
            project_connection_stats(&stats).packet_loss_percent,
            Some(100.0)
        );
    }
}

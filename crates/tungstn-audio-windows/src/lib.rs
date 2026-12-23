//! Explicit Windows source audio. Process loopback is independent of the active
//! endpoint and excludes the native room owner from system capture.
#[cfg(target_os = "windows")]
mod capture;
#[cfg(target_os = "windows")]
mod inventory;
#[cfg(target_os = "windows")]
mod native;
#[cfg(target_os = "windows")]
pub use capture::ScreenAudioCaptureSession;
#[cfg(target_os = "windows")]
pub use inventory::WindowsScreenAudioInventory;

use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Identity {
    pub pid: u32,
    pub started: u64,
    pub owner: u32,
    pub owner_started: u64,
    pub exclude: bool,
}
#[derive(Clone, Debug)]
pub struct ScreenAudioCaptureTarget {
    object: String,
    label: String,
    #[cfg(target_os = "windows")]
    identity: Identity,
}
impl ScreenAudioCaptureTarget {
    pub fn new(object: impl Into<String>, label: impl Into<String>) -> Option<Self> {
        let object = object.into();
        let label = label.into();
        if object.len() > 512 || label.trim().is_empty() || label.len() > 512 {
            return None;
        }
        let identity: Identity = serde_json::from_str(&object).ok()?;
        if identity.pid == 0
            || identity.started == 0
            || identity.owner == 0
            || identity.owner_started == 0
            || (identity.exclude
                && (identity.pid != identity.owner || identity.started != identity.owner_started))
        {
            return None;
        }
        Some(Self {
            object,
            label,
            #[cfg(target_os = "windows")]
            identity,
        })
    }
    pub fn target_object(&self) -> &str {
        &self.object
    }
    pub fn label(&self) -> &str {
        &self.label
    }
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScreenAudioPcmFrame {
    sequence: u64,
    capture_timestamp_us: u64,
    samples: Box<[i16]>,
}
impl ScreenAudioPcmFrame {
    pub const fn sequence(&self) -> u64 {
        self.sequence
    }
    pub const fn capture_timestamp_us(&self) -> u64 {
        self.capture_timestamp_us
    }
    pub fn samples(&self) -> &[i16] {
        &self.samples
    }
    pub fn into_parts(self) -> (u64, u64, Box<[i16]>) {
        (self.sequence, self.capture_timestamp_us, self.samples)
    }
}

#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum ScreenAudioError {
    #[error("source audio requires Windows build 20348 or later")]
    Unsupported,
    #[error("the selected audio source or room owner exited; refresh the source list")]
    SourceExpired,
    #[error("capturing Tungstn's own process tree is not permitted")]
    OwnProcess,
    #[error("audio capture stopped because its clock or bounded queue lost continuity")]
    Discontinuity,
    #[error("audio activation timed out or was cancelled")]
    Timeout,
    #[error("Windows source audio failed: {0}")]
    Native(String),
}
#[cfg(target_os = "windows")]
impl From<windows::core::Error> for ScreenAudioError {
    fn from(error: windows::core::Error) -> Self {
        Self::Native(error.to_string())
    }
}

/// Fixed 48-kHz stereo, 10-ms framing shared with the existing publisher. A full
/// queue is a discontinuity, never permission to drop audio and keep numbering.
#[cfg(any(target_os = "windows", test))]
#[derive(Default)]
struct Framer {
    inner: tungstn_media::ScreenAudioFramer,
}
#[cfg(any(target_os = "windows", test))]
impl Framer {
    fn push(
        &mut self,
        samples: &[i16],
        capture_timestamp_us: u64,
        mut emit: impl FnMut(ScreenAudioPcmFrame) -> Result<(), ScreenAudioError>,
    ) -> Result<(), ScreenAudioError> {
        self.inner
            .push_with(samples, capture_timestamp_us, |packet| {
                let (sequence, capture_timestamp_us, samples) = packet.into_parts();
                emit(ScreenAudioPcmFrame {
                    sequence,
                    capture_timestamp_us,
                    samples,
                })
            })
            .map_err(|error| match error {
                tungstn_media::ScreenAudioPushError::Framing(_) => ScreenAudioError::Discontinuity,
                tungstn_media::ScreenAudioPushError::Emit(error) => error,
            })
    }
}

/// Sliding-window clock continuity detector for WASAPI capture.
///
/// Replaces the unbounded cumulative `pcm_position` vs. QPC drift check that terminated healthy
/// ±100 ppm streams after ~42 minutes. Steady crystal skew stays under ~1 ms across each 10 s
/// sliding window, while genuine clock stalls, single-step or multi-packet > 250 ms jumps, and
/// backwards QPC or PCM jumps fail closed with `ScreenAudioError::Discontinuity`.
#[cfg(any(target_os = "windows", test))]
struct ClockContinuityDetector {
    window_duration_us: u64,
    checkpoint_interval_us: u64,
    max_discontinuity_us: u64,
    last: Option<ClockObservation>,
    checkpoints: std::collections::VecDeque<ClockObservation>,
}

#[cfg(any(target_os = "windows", test))]
#[derive(Clone, Copy, Debug)]
struct ClockObservation {
    pcm_frames: u64,
    clock_us: u64,
}

#[cfg(any(target_os = "windows", test))]
impl Default for ClockContinuityDetector {
    fn default() -> Self {
        Self::new(10_000_000, 1_000_000, 250_000)
    }
}

#[cfg(any(target_os = "windows", test))]
impl ClockContinuityDetector {
    fn new(
        window_duration_us: u64,
        checkpoint_interval_us: u64,
        max_discontinuity_us: u64,
    ) -> Self {
        Self {
            window_duration_us,
            checkpoint_interval_us,
            max_discontinuity_us,
            last: None,
            checkpoints: std::collections::VecDeque::with_capacity(16),
        }
    }

    fn is_anchored(&self) -> bool {
        self.last.is_some()
    }

    fn observe(&mut self, pcm_frames: u64, clock_us: u64) -> Result<(), ScreenAudioError> {
        let current = ClockObservation {
            pcm_frames,
            clock_us,
        };
        let Some(previous) = self.last else {
            self.last = Some(current);
            self.checkpoints.push_back(current);
            return Ok(());
        };

        if pcm_frames <= previous.pcm_frames || clock_us < previous.clock_us {
            return Err(ScreenAudioError::Discontinuity);
        }

        let step_pcm_us = pcm_frames_delta_us(pcm_frames - previous.pcm_frames);
        let step_clock_us = clock_us - previous.clock_us;
        if step_pcm_us.abs_diff(step_clock_us) > self.max_discontinuity_us {
            return Err(ScreenAudioError::Discontinuity);
        }

        while self.checkpoints.len() > 1
            && self.checkpoints.get(1).is_some_and(|next| {
                clock_us.saturating_sub(next.clock_us) >= self.window_duration_us
            })
        {
            self.checkpoints.pop_front();
        }

        for checkpoint in &self.checkpoints {
            let window_pcm_us = pcm_frames_delta_us(pcm_frames - checkpoint.pcm_frames);
            let window_clock_us = clock_us - checkpoint.clock_us;
            if window_pcm_us.abs_diff(window_clock_us) > self.max_discontinuity_us {
                return Err(ScreenAudioError::Discontinuity);
            }
        }

        if self.checkpoints.back().is_none_or(|back| {
            clock_us.saturating_sub(back.clock_us) >= self.checkpoint_interval_us
        }) {
            self.checkpoints.push_back(current);
        }

        self.last = Some(current);
        Ok(())
    }
}

#[cfg(any(target_os = "windows", test))]
fn pcm_frames_delta_us(delta_frames: u64) -> u64 {
    let micros = (u128::from(delta_frames) * 1_000_000 + 24_000)
        / u128::from(tungstn_media::SCREEN_AUDIO_SAMPLE_RATE);
    micros.min(u128::from(u64::MAX)) as u64
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn frames_preserve_pcm_and_timestamps_across_packet_boundaries() {
        let mut framer = Framer::default();
        let mut frames = Vec::new();
        let base_us = 1_000_000_u64;
        let chunks = [
            (vec![1; 200], base_us),
            (
                vec![2; 1400],
                base_us + tungstn_media::sample_frames_to_us(100),
            ),
            (
                vec![3; 320],
                base_us + tungstn_media::sample_frames_to_us(800),
            ),
        ];
        for (samples, timestamp_us) in chunks {
            framer
                .push(&samples, timestamp_us, |frame| {
                    assert_eq!(frame.samples().len(), 960);
                    frames.push(frame.into_parts());
                    Ok(())
                })
                .expect("bounded PCM");
        }
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0].0, 1);
        assert_eq!(frames[0].1, base_us);
        assert_eq!(frames[1].0, 2);
        assert_eq!(frames[1].1, base_us + 10_000);
        assert_eq!(&frames[0].2[..200], &[1; 200]);
        assert_eq!(&frames[1].2[640..], &[3; 320]);
        assert!(
            framer
                .push(&[0; 960], base_us + 20_000, |_| Err(
                    ScreenAudioError::Discontinuity
                ))
                .is_err()
        );
    }

    #[test]
    fn pcm_frame_accessors_return_sequence_timestamp_and_samples() {
        let frame = ScreenAudioPcmFrame {
            sequence: 9,
            capture_timestamp_us: 77_000,
            samples: vec![12; 960].into_boxed_slice(),
        };
        assert_eq!(frame.sequence(), 9);
        assert_eq!(frame.capture_timestamp_us(), 77_000);
        assert_eq!(frame.samples(), &[12; 960]);
        let (sequence, timestamp_us, samples) = frame.into_parts();
        assert_eq!(sequence, 9);
        assert_eq!(timestamp_us, 77_000);
        assert_eq!(&*samples, &[12; 960]);
    }

    #[test]
    fn private_target_rejects_unknown_fields_and_invalid_exclusion() {
        let valid = r#"{"pid":12,"started":99,"owner":11,"owner_started":98,"exclude":false}"#;
        assert!(ScreenAudioCaptureTarget::new(valid, "application").is_some());
        assert!(ScreenAudioCaptureTarget::new(valid.replace("false", "true"), "system").is_none());
        assert!(ScreenAudioCaptureTarget::new(valid.replace("12", "0"), "application").is_none());
        assert!(
            ScreenAudioCaptureTarget::new(
                valid.replace("false", "false,\"handle\":4"),
                "application"
            )
            .is_none()
        );
    }

    #[test]
    fn sliding_window_detector_tolerates_two_hours_of_plus_and_minus_100_ppm_skew() {
        const TWO_HOUR_PACKETS: u64 = 720_000;
        const BASE_US: u64 = 10_000_000;

        for ppm_scale in [1_000_100_u128, 999_900_u128] {
            let mut detector = ClockContinuityDetector::default();
            assert!(!detector.is_anchored());
            for packet in 0..TWO_HOUR_PACKETS {
                let pcm_frames = packet * 480;
                let elapsed_us = (u128::from(packet) * 10_000 * ppm_scale / 1_000_000) as u64;
                detector
                    .observe(pcm_frames, BASE_US + elapsed_us)
                    .expect("steady +/-100 ppm crystal skew must not fault over 2 hours");
            }
            assert!(detector.is_anchored());
            assert!(
                detector.checkpoints.len() <= 12,
                "checkpoint ring must stay bounded"
            );
        }
    }

    #[test]
    fn sliding_window_detector_catches_stalls_large_jumps_and_backwards_clocks() {
        // 1. Single-step discontinuity > 250 ms.
        let mut detector = ClockContinuityDetector::default();
        detector.observe(0, 1_000_000).expect("anchor");
        detector
            .observe(480, 1_260_000)
            .expect("exact 250 ms step delta is within threshold");
        assert_eq!(
            detector.observe(960, 1_520_001),
            Err(ScreenAudioError::Discontinuity)
        );

        // 2. Genuine frozen-clock stall > 250 ms (PCM advances while QPC stops).
        let mut frozen = ClockContinuityDetector::default();
        frozen.observe(0, 5_000_000).expect("anchor");
        let mut hit_discontinuity = false;
        for step in 1..=30_u64 {
            if frozen.observe(step * 480, 5_000_000) == Err(ScreenAudioError::Discontinuity) {
                hit_discontinuity = true;
                break;
            }
        }
        assert!(hit_discontinuity, "frozen clock stall must fail closed");

        // 3. Multi-packet cumulative stall > 250 ms within a short window (five 60 ms pauses).
        let mut multi_stall = ClockContinuityDetector::default();
        multi_stall.observe(0, 2_000_000).expect("anchor");
        let mut caught_window_stall = false;
        for step in 1..=6_u64 {
            // Each packet delivers 10 ms PCM while QPC advances 70 ms (+60 ms stall per step).
            if multi_stall.observe(step * 480, 2_000_000 + step * 70_000)
                == Err(ScreenAudioError::Discontinuity)
            {
                caught_window_stall = true;
                break;
            }
        }
        assert!(
            caught_window_stall,
            "multi-packet stall inside sliding window must fail closed"
        );

        // 4. Backwards QPC jump.
        let mut backwards_clock = ClockContinuityDetector::default();
        backwards_clock.observe(0, 3_000_000).expect("anchor");
        backwards_clock
            .observe(480, 3_010_000)
            .expect("normal step");
        assert_eq!(
            backwards_clock.observe(960, 3_009_999),
            Err(ScreenAudioError::Discontinuity)
        );

        // 5. Backwards or stagnant PCM position jump.
        let mut backwards_pcm = ClockContinuityDetector::default();
        backwards_pcm.observe(480, 4_000_000).expect("anchor");
        assert_eq!(
            backwards_pcm.observe(480, 4_010_000),
            Err(ScreenAudioError::Discontinuity)
        );
        assert_eq!(
            backwards_pcm.observe(240, 4_020_000),
            Err(ScreenAudioError::Discontinuity)
        );
    }
}

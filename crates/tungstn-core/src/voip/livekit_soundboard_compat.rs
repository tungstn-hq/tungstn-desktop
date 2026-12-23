//! LiveKit custom-audio adapter for optional non-MSC4577 soundboard compatibility fallback.
//!
//! Publishes a dedicated `com.tungstn.soundboard.compat` stereo 48 kHz audio track backed by
//! `NativeAudioSource` so legacy Element Call participants hear soundboard audio without
//! touching the user's real microphone track or PTT gate. MSC4577-capable Tungstn peers ignore
//! `com.tungstn.soundboard.compat` in `should_subscribe_to_publication` to prevent double playback.

use std::borrow::Cow;

use livekit::{
    prelude::LocalAudioTrack,
    webrtc::{
        audio_frame::AudioFrame,
        audio_source::{AudioSourceOptions, RtcAudioSource, native::NativeAudioSource},
    },
};
use thiserror::Error;

use super::soundboard_transport::{
    SOUNDBOARD_COMPAT_CHANNELS, SOUNDBOARD_COMPAT_SAMPLE_RATE,
    SOUNDBOARD_COMPAT_SAMPLES_PER_CHANNEL_10MS, SOUNDBOARD_COMPAT_TRACK_NAME,
};

const QUEUE_SIZE_MS: u32 = 100;
/// 10 ms stereo 48 kHz frame = 480 frames * 2 channels = 960 i16 samples.
pub(crate) const COMPAT_FRAME_SAMPLES: usize =
    (SOUNDBOARD_COMPAT_CHANNELS * SOUNDBOARD_COMPAT_SAMPLES_PER_CHANNEL_10MS) as usize;
/// Short 20 ms linear ramp (960 stereo frames = 1,920 samples) to prevent clicks on edge/preempt.
pub(crate) const COMPAT_RAMP_FRAMES: usize = 960;

#[derive(Clone, Debug)]
pub(crate) struct CompatSoundboardAudioSource {
    source: NativeAudioSource,
}

impl CompatSoundboardAudioSource {
    pub(crate) fn new() -> Self {
        Self {
            source: NativeAudioSource::new(
                AudioSourceOptions::default(),
                SOUNDBOARD_COMPAT_SAMPLE_RATE,
                SOUNDBOARD_COMPAT_CHANNELS,
                QUEUE_SIZE_MS,
            ),
        }
    }

    pub(crate) fn create_track(&self) -> LocalAudioTrack {
        LocalAudioTrack::create_audio_track(
            SOUNDBOARD_COMPAT_TRACK_NAME,
            RtcAudioSource::Native(self.source.clone()),
        )
    }

    pub(crate) async fn capture_10ms(
        &self,
        samples: &[i16],
    ) -> Result<(), CompatSoundboardAudioError> {
        if samples.len() != COMPAT_FRAME_SAMPLES {
            return Err(CompatSoundboardAudioError::InvalidFrameSize {
                expected: COMPAT_FRAME_SAMPLES,
                actual: samples.len(),
            });
        }
        let frame = AudioFrame {
            data: Cow::Borrowed(samples),
            sample_rate: SOUNDBOARD_COMPAT_SAMPLE_RATE,
            num_channels: SOUNDBOARD_COMPAT_CHANNELS,
            samples_per_channel: SOUNDBOARD_COMPAT_SAMPLES_PER_CHANNEL_10MS,
        };
        self.source
            .capture_frame(&frame)
            .await
            .map_err(|error| CompatSoundboardAudioError::Capture(error.to_string()))
    }

    pub(crate) fn clear_buffer(&self) {
        self.source.clear_buffer();
    }
}

/// Apply a short linear fade-out at the end of a stereo PCM buffer and split it into
/// zero-padded 10 ms frames (`960` interleaved `i16` samples each).
pub(crate) fn prepare_compat_frames(
    mut pcm_i16: Vec<i16>,
    fade_in_for_preempt: bool,
) -> Vec<Vec<i16>> {
    if pcm_i16.is_empty() {
        return Vec::new();
    }
    let total_stereo_frames = pcm_i16.len() / (SOUNDBOARD_COMPAT_CHANNELS as usize);
    if total_stereo_frames == 0 {
        return Vec::new();
    }
    let ramp_frames = COMPAT_RAMP_FRAMES.min(total_stereo_frames);

    if fade_in_for_preempt && ramp_frames > 0 {
        for frame_idx in 0..ramp_frames {
            let gain = frame_idx as f32 / ramp_frames as f32;
            let sample_idx = frame_idx * 2;
            pcm_i16[sample_idx] = (f32::from(pcm_i16[sample_idx]) * gain).round() as i16;
            pcm_i16[sample_idx + 1] = (f32::from(pcm_i16[sample_idx + 1]) * gain).round() as i16;
        }
    }

    let fade_out_start = total_stereo_frames - ramp_frames;
    if ramp_frames > 0 {
        for offset in 0..ramp_frames {
            let remaining = ramp_frames - 1 - offset;
            let gain = remaining as f32 / ramp_frames as f32;
            let sample_idx = (fade_out_start + offset) * 2;
            pcm_i16[sample_idx] = (f32::from(pcm_i16[sample_idx]) * gain).round() as i16;
            pcm_i16[sample_idx + 1] = (f32::from(pcm_i16[sample_idx + 1]) * gain).round() as i16;
        }
    }

    let mut frames = Vec::with_capacity(pcm_i16.len().div_ceil(COMPAT_FRAME_SAMPLES));
    for chunk in pcm_i16.chunks(COMPAT_FRAME_SAMPLES) {
        if chunk.len() == COMPAT_FRAME_SAMPLES {
            frames.push(chunk.to_vec());
        } else {
            let mut padded = vec![0i16; COMPAT_FRAME_SAMPLES];
            padded[..chunk.len()].copy_from_slice(chunk);
            frames.push(padded);
        }
    }
    frames
}

#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub(crate) enum CompatSoundboardAudioError {
    #[error("invalid soundboard compat audio frame size: expected {expected}, got {actual}")]
    InvalidFrameSize { expected: usize, actual: usize },
    #[error("LiveKit rejected a soundboard compat audio frame: {0}")]
    Capture(String),
}

#[cfg(test)]
mod tests {
    use super::{COMPAT_FRAME_SAMPLES, prepare_compat_frames};

    #[test]
    fn prepares_zero_padded_ten_millisecond_frames_with_tail_ramp() {
        // 1000 stereo frames = 2000 samples (> 1 frame of 960, < 3 frames of 2880).
        let pcm = vec![10_000i16; 2_000];
        let frames = prepare_compat_frames(pcm, true);
        assert_eq!(frames.len(), 3);
        for frame in &frames {
            assert_eq!(frame.len(), COMPAT_FRAME_SAMPLES);
        }
        // Preempt fade-in starts at 0.
        assert_eq!(frames[0][0], 0);
        assert_eq!(frames[0][1], 0);
        // Tail fade-out decays to 0 at sample index 1998..2000 (frame 2, offset 78..80).
        assert_eq!(frames[2][78], 0);
        assert_eq!(frames[2][79], 0);
        // Remainder of final frame is zero-padded.
        assert!(frames[2][80..].iter().all(|&sample| sample == 0));
    }
}

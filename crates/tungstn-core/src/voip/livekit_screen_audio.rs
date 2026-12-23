//! LiveKit custom-audio adapter for native screen audio.

use std::borrow::Cow;

use livekit::{
    prelude::LocalAudioTrack,
    webrtc::{
        audio_frame::AudioFrame,
        audio_source::{AudioSourceOptions, RtcAudioSource, native::NativeAudioSource},
    },
};
use thiserror::Error;
use tungstn_media_worker_protocol::{
    SCREEN_AUDIO_CHANNELS, SCREEN_AUDIO_SAMPLE_RATE, SCREEN_AUDIO_SAMPLES_PER_CHANNEL,
};

/// Disabling LiveKit's internal 100 ms buffer removes WebRTC's competing 10 ms `RepeatingTaskHandle`
/// timer so capture paces `encoder_queue_` directly and RTCP SR tracks hardware crystal skew.
const QUEUE_SIZE_MS: u32 = 0;

#[derive(Clone, Debug)]
pub(crate) struct LiveKitScreenAudioSource {
    source: NativeAudioSource,
}

impl LiveKitScreenAudioSource {
    pub(crate) fn new() -> Self {
        Self {
            source: NativeAudioSource::new(
                AudioSourceOptions::default(),
                SCREEN_AUDIO_SAMPLE_RATE,
                SCREEN_AUDIO_CHANNELS,
                QUEUE_SIZE_MS,
            ),
        }
    }

    pub(crate) fn create_track(&self, name: &str) -> LocalAudioTrack {
        LocalAudioTrack::create_audio_track(name, RtcAudioSource::Native(self.source.clone()))
    }

    pub(crate) async fn capture(&self, samples: &[i16]) -> Result<(), LiveKitScreenAudioError> {
        let expected = (SCREEN_AUDIO_CHANNELS * SCREEN_AUDIO_SAMPLES_PER_CHANNEL) as usize;
        if samples.len() != expected {
            return Err(LiveKitScreenAudioError::InvalidFrameSize {
                expected,
                actual: samples.len(),
            });
        }
        let frame = AudioFrame {
            data: Cow::Borrowed(samples),
            sample_rate: SCREEN_AUDIO_SAMPLE_RATE,
            num_channels: SCREEN_AUDIO_CHANNELS,
            samples_per_channel: SCREEN_AUDIO_SAMPLES_PER_CHANNEL,
        };
        self.source
            .capture_frame(&frame)
            .await
            .map_err(|error| LiveKitScreenAudioError::Capture(error.to_string()))
    }

    pub(crate) fn clear_buffer(&self) {
        self.source.clear_buffer();
    }
}

#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub(crate) enum LiveKitScreenAudioError {
    #[error("invalid screen-audio frame size: expected {expected}, got {actual}")]
    InvalidFrameSize { expected: usize, actual: usize },
    #[error("LiveKit rejected a native screen-audio frame: {0}")]
    Capture(String),
}

#[cfg(test)]
mod tests {
    use tungstn_media_worker_protocol::{
        SCREEN_AUDIO_CHANNELS, SCREEN_AUDIO_SAMPLE_RATE, SCREEN_AUDIO_SAMPLES_PER_CHANNEL,
    };

    use super::QUEUE_SIZE_MS;

    #[test]
    fn source_uses_zero_queue_and_ten_millisecond_stereo_frames() {
        assert_eq!(QUEUE_SIZE_MS, 0);
        assert_eq!(SCREEN_AUDIO_SAMPLE_RATE, 48_000);
        assert_eq!(SCREEN_AUDIO_CHANNELS, 2);
        assert_eq!(SCREEN_AUDIO_SAMPLES_PER_CHANNEL, 480);
        assert_eq!(
            SCREEN_AUDIO_CHANNELS * SCREEN_AUDIO_SAMPLES_PER_CHANNEL,
            960
        );
    }
}

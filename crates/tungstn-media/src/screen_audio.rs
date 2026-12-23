//! Portable native screen-audio contracts shared by platform adapters and IPC projections.

use thiserror::Error;

/// Shared native screen-audio sample rate in Hz.
pub const SCREEN_AUDIO_SAMPLE_RATE: u32 = 48_000;
/// Shared native screen-audio channel count (stereo interleaved).
pub const SCREEN_AUDIO_CHANNELS: u32 = 2;
/// Samples per channel in one 10 ms native screen-audio frame.
pub const SCREEN_AUDIO_FRAME_SAMPLES_PER_CHANNEL: u32 = 480;
/// Total interleaved `i16` samples in one 10 ms stereo screen-audio frame.
pub const SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES: usize =
    (SCREEN_AUDIO_FRAME_SAMPLES_PER_CHANNEL * SCREEN_AUDIO_CHANNELS) as usize;
/// Nominal duration of one native screen-audio frame in microseconds (10 ms).
pub const SCREEN_AUDIO_FRAME_DURATION_US: u64 = 10_000;
/// Standard 5 ms fade length in stereo sample-frames (`480` interleaved stereo samples).
pub const SCREEN_AUDIO_FADE_FRAMES: usize = 240;

const MAX_SOURCE_ID_BYTES: usize = 128;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ScreenAudioSourceId(Box<str>);

impl ScreenAudioSourceId {
    pub fn new(value: impl Into<Box<str>>) -> Result<Self, ScreenAudioContractError> {
        let value = value.into();
        if value.is_empty() {
            return Err(ScreenAudioContractError::EmptySourceId);
        }
        if value.len() > MAX_SOURCE_ID_BYTES {
            return Err(ScreenAudioContractError::SourceIdTooLong);
        }
        Ok(Self(value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScreenAudioSourceKind {
    Application,
    SystemOutput,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScreenAudioCandidate {
    id: ScreenAudioSourceId,
    kind: ScreenAudioSourceKind,
    label: Box<str>,
    detail: Option<Box<str>>,
    suggested: bool,
    suggestion_reason: Option<Box<str>>,
    available: bool,
    unavailable_reason: Option<Box<str>>,
}

impl ScreenAudioCandidate {
    pub fn new(
        id: ScreenAudioSourceId,
        kind: ScreenAudioSourceKind,
        label: impl Into<Box<str>>,
    ) -> Result<Self, ScreenAudioContractError> {
        let label = label.into();
        if label.trim().is_empty() {
            return Err(ScreenAudioContractError::EmptyCandidateLabel);
        }
        Ok(Self {
            id,
            kind,
            label,
            detail: None,
            suggested: false,
            suggestion_reason: None,
            available: true,
            unavailable_reason: None,
        })
    }

    pub fn id(&self) -> &ScreenAudioSourceId {
        &self.id
    }

    pub const fn kind(&self) -> ScreenAudioSourceKind {
        self.kind
    }

    pub fn label(&self) -> &str {
        &self.label
    }

    pub fn detail(&self) -> Option<&str> {
        self.detail.as_deref()
    }

    pub const fn suggested(&self) -> bool {
        self.suggested
    }

    pub fn suggestion_reason(&self) -> Option<&str> {
        self.suggestion_reason.as_deref()
    }

    pub const fn available(&self) -> bool {
        self.available
    }

    pub fn unavailable_reason(&self) -> Option<&str> {
        self.unavailable_reason.as_deref()
    }

    pub fn with_detail(mut self, detail: Option<Box<str>>) -> Self {
        self.detail = detail;
        self
    }

    pub fn with_suggestion(mut self, reason: impl Into<Box<str>>) -> Self {
        self.suggested = true;
        self.suggestion_reason = Some(reason.into());
        self
    }

    pub fn unavailable(mut self, reason: impl Into<Box<str>>) -> Self {
        self.available = false;
        self.unavailable_reason = Some(reason.into());
        self
    }
}

#[derive(Clone, Copy, Debug, Error, PartialEq, Eq)]
pub enum ScreenAudioContractError {
    #[error("screen-audio source ID cannot be empty")]
    EmptySourceId,
    #[error("screen-audio source ID is too long")]
    SourceIdTooLong,
    #[error("screen-audio candidate label cannot be empty")]
    EmptyCandidateLabel,
}

#[cfg(test)]
mod tests {
    use super::{
        ScreenAudioCandidate, ScreenAudioContractError, ScreenAudioSourceId, ScreenAudioSourceKind,
    };

    #[test]
    fn candidate_keeps_platform_handle_out_of_the_contract() {
        let candidate = ScreenAudioCandidate::new(
            ScreenAudioSourceId::new("pw-generation-4-a1b2").expect("valid ID"),
            ScreenAudioSourceKind::Application,
            "Game",
        )
        .expect("valid candidate")
        .with_detail(Some("Game audio".into()))
        .with_suggestion("currently playing audio");

        assert_eq!(candidate.id().as_str(), "pw-generation-4-a1b2");
        assert_eq!(candidate.detail(), Some("Game audio"));
        assert!(candidate.suggested());
        assert!(candidate.available());
    }

    #[test]
    fn source_id_rejects_empty_values() {
        assert_eq!(
            ScreenAudioSourceId::new(""),
            Err(ScreenAudioContractError::EmptySourceId)
        );
    }
}

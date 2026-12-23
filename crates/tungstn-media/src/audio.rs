//! SDK-free audio device, processing, and session contracts.

use std::fmt;

use thiserror::Error;

/// Stable platform identifier for one audio endpoint.
#[derive(Clone, PartialEq, Eq, Hash)]
pub struct AudioDeviceId(Box<str>);

impl AudioDeviceId {
    pub fn new(value: impl Into<Box<str>>) -> Result<Self, AudioContractError> {
        let value = value.into();
        if value.is_empty() {
            return Err(AudioContractError::EmptyDeviceId);
        }

        Ok(Self(value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for AudioDeviceId {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_tuple("AudioDeviceId")
            .field(&self.0)
            .finish()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AudioDeviceKind {
    Input,
    Output,
}

/// One device returned by the platform-native audio inventory.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AudioDeviceInfo {
    id: AudioDeviceId,
    name: Box<str>,
    kind: AudioDeviceKind,
}

impl AudioDeviceInfo {
    pub fn new(id: AudioDeviceId, name: impl Into<Box<str>>, kind: AudioDeviceKind) -> Self {
        Self {
            id,
            name: name.into(),
            kind,
        }
    }

    pub fn id(&self) -> &AudioDeviceId {
        &self.id
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub const fn kind(&self) -> AudioDeviceKind {
        self.kind
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AudioDeviceInventory {
    inputs: Vec<AudioDeviceInfo>,
    outputs: Vec<AudioDeviceInfo>,
}

impl AudioDeviceInventory {
    pub fn new(
        inputs: Vec<AudioDeviceInfo>,
        outputs: Vec<AudioDeviceInfo>,
    ) -> Result<Self, AudioContractError> {
        if inputs
            .iter()
            .any(|device| device.kind() != AudioDeviceKind::Input)
        {
            return Err(AudioContractError::MismatchedDeviceKind {
                expected: AudioDeviceKind::Input,
            });
        }
        if outputs
            .iter()
            .any(|device| device.kind() != AudioDeviceKind::Output)
        {
            return Err(AudioContractError::MismatchedDeviceKind {
                expected: AudioDeviceKind::Output,
            });
        }

        Ok(Self { inputs, outputs })
    }

    pub fn inputs(&self) -> &[AudioDeviceInfo] {
        &self.inputs
    }

    pub fn outputs(&self) -> &[AudioDeviceInfo] {
        &self.outputs
    }
}

/// A saved device choice. System-default routing is represented without a magic identifier.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum AudioDeviceSelection {
    #[default]
    SystemDefault,
    Device(AudioDeviceId),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AudioProcessingConfig {
    echo_cancellation: bool,
    noise_suppression: bool,
    automatic_gain_control: bool,
}

impl AudioProcessingConfig {
    pub const fn new(
        echo_cancellation: bool,
        noise_suppression: bool,
        automatic_gain_control: bool,
    ) -> Self {
        Self {
            echo_cancellation,
            noise_suppression,
            automatic_gain_control,
        }
    }

    pub const fn echo_cancellation(self) -> bool {
        self.echo_cancellation
    }

    pub const fn noise_suppression(self) -> bool {
        self.noise_suppression
    }

    pub const fn automatic_gain_control(self) -> bool {
        self.automatic_gain_control
    }
}

impl Default for AudioProcessingConfig {
    fn default() -> Self {
        Self::new(true, true, true)
    }
}

/// Platform-neutral requested audio state used by every desktop backend.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AudioSessionConfig {
    input: AudioDeviceSelection,
    output: AudioDeviceSelection,
    processing: AudioProcessingConfig,
    microphone_muted: bool,
    deafened: bool,
}

impl AudioSessionConfig {
    pub fn new(
        input: AudioDeviceSelection,
        output: AudioDeviceSelection,
        processing: AudioProcessingConfig,
        microphone_muted: bool,
        deafened: bool,
    ) -> Self {
        Self {
            input,
            output,
            processing,
            microphone_muted,
            deafened,
        }
    }

    pub fn input(&self) -> &AudioDeviceSelection {
        &self.input
    }

    pub fn output(&self) -> &AudioDeviceSelection {
        &self.output
    }

    pub const fn processing(&self) -> AudioProcessingConfig {
        self.processing
    }

    pub const fn microphone_muted(&self) -> bool {
        self.microphone_muted
    }

    pub const fn deafened(&self) -> bool {
        self.deafened
    }

    pub fn with_input(mut self, input: AudioDeviceSelection) -> Self {
        self.input = input;
        self
    }

    pub fn with_output(mut self, output: AudioDeviceSelection) -> Self {
        self.output = output;
        self
    }

    pub const fn with_processing(mut self, processing: AudioProcessingConfig) -> Self {
        self.processing = processing;
        self
    }

    pub const fn with_microphone_muted(mut self, muted: bool) -> Self {
        self.microphone_muted = muted;
        self
    }

    pub const fn with_deafened(mut self, deafened: bool) -> Self {
        self.deafened = deafened;
        self
    }
}

impl Default for AudioSessionConfig {
    fn default() -> Self {
        Self::new(
            AudioDeviceSelection::SystemDefault,
            AudioDeviceSelection::SystemDefault,
            AudioProcessingConfig::default(),
            false,
            false,
        )
    }
}

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum AudioContractError {
    #[error("audio device ID must not be empty")]
    EmptyDeviceId,
    #[error("audio inventory contained a device outside its {expected:?} collection")]
    MismatchedDeviceKind { expected: AudioDeviceKind },
}

#[cfg(test)]
mod tests {
    use super::{
        AudioContractError, AudioDeviceId, AudioDeviceInfo, AudioDeviceInventory, AudioDeviceKind,
        AudioDeviceSelection, AudioProcessingConfig, AudioSessionConfig,
    };

    #[test]
    fn device_ids_reject_ambiguous_empty_values() {
        assert_eq!(
            AudioDeviceId::new(""),
            Err(AudioContractError::EmptyDeviceId)
        );
    }

    #[test]
    fn inventory_rejects_devices_in_the_wrong_collection() {
        let output = AudioDeviceInfo::new(
            AudioDeviceId::new("speaker").expect("valid ID"),
            "Speaker",
            AudioDeviceKind::Output,
        );

        assert_eq!(
            AudioDeviceInventory::new(vec![output], Vec::new()),
            Err(AudioContractError::MismatchedDeviceKind {
                expected: AudioDeviceKind::Input,
            })
        );
    }

    #[test]
    fn defaults_request_system_devices_and_voice_processing() {
        let config = AudioSessionConfig::default();

        assert_eq!(config.input(), &AudioDeviceSelection::SystemDefault);
        assert_eq!(config.output(), &AudioDeviceSelection::SystemDefault);
        assert_eq!(
            config.processing(),
            AudioProcessingConfig::new(true, true, true)
        );
        assert!(!config.microphone_muted());
        assert!(!config.deafened());
    }
}

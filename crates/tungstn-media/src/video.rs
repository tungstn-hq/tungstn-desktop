use std::fmt;

use thiserror::Error;

use crate::VideoCodec;

/// Stable identifier for one native codec implementation.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct VideoCodecImplementationId(Box<str>);

impl VideoCodecImplementationId {
    pub fn new(value: impl Into<Box<str>>) -> Result<Self, VideoCapabilityError> {
        let value = value.into();
        if value.is_empty() {
            return Err(VideoCapabilityError::EmptyImplementationId);
        }
        Ok(Self(value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for VideoCodecImplementationId {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

/// Whether a codec operation runs on fixed-function/GPU hardware or the CPU.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VideoAccelerationKind {
    Hardware,
    Software,
}

/// A direction supported by one codec implementation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VideoCodecOperation {
    Encode,
    Decode,
}

/// Codec profiles understood by Tungstn's portable settings and policy layer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VideoCodecProfile {
    H264ConstrainedBaseline,
    H264Main,
    H264High,
    H265Main,
    H265Main10,
    Vp8,
    Vp9Profile0,
    Vp9Profile2,
    Av1Profile0,
    Av1Profile1,
}

impl VideoCodecProfile {
    pub const fn codec(self) -> VideoCodec {
        match self {
            Self::H264ConstrainedBaseline | Self::H264Main | Self::H264High => VideoCodec::H264,
            Self::H265Main | Self::H265Main10 => VideoCodec::H265,
            Self::Vp8 => VideoCodec::Vp8,
            Self::Vp9Profile0 | Self::Vp9Profile2 => VideoCodec::Vp9,
            Self::Av1Profile0 | Self::Av1Profile1 => VideoCodec::Av1,
        }
    }
}

/// Encryption validation state for a codec implementation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VideoCodecE2eeStatus {
    /// The capability exists locally, but its encrypted LiveKit round trip has not passed yet.
    Unverified,
    /// The implementation passed the pinned SDK's encrypted publish/receive proof.
    Verified,
    /// The transport cannot apply Tungstn's required frame encryption to this path.
    Unsupported,
}

/// Portable facts about one native codec implementation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VideoCodecCapability {
    implementation_id: VideoCodecImplementationId,
    display_name: Box<str>,
    codec: VideoCodec,
    profiles: Box<[VideoCodecProfile]>,
    operations: Box<[VideoCodecOperation]>,
    acceleration: VideoAccelerationKind,
    e2ee_status: VideoCodecE2eeStatus,
}

impl VideoCodecCapability {
    pub fn new(
        implementation_id: VideoCodecImplementationId,
        display_name: impl Into<Box<str>>,
        codec: VideoCodec,
        profiles: impl IntoIterator<Item = VideoCodecProfile>,
        operations: impl IntoIterator<Item = VideoCodecOperation>,
        acceleration: VideoAccelerationKind,
        e2ee_status: VideoCodecE2eeStatus,
    ) -> Result<Self, VideoCapabilityError> {
        let display_name = display_name.into();
        if display_name.is_empty() {
            return Err(VideoCapabilityError::EmptyDisplayName);
        }

        let profiles = deduplicate(profiles);
        if let Some(profile) = profiles.iter().find(|profile| profile.codec() != codec) {
            return Err(VideoCapabilityError::ProfileCodecMismatch {
                codec,
                profile: *profile,
            });
        }
        let operations = deduplicate(operations);
        if operations.is_empty() {
            return Err(VideoCapabilityError::EmptyOperations);
        }

        Ok(Self {
            implementation_id,
            display_name,
            codec,
            profiles,
            operations,
            acceleration,
            e2ee_status,
        })
    }

    pub fn implementation_id(&self) -> &VideoCodecImplementationId {
        &self.implementation_id
    }

    pub fn display_name(&self) -> &str {
        &self.display_name
    }

    pub const fn codec(&self) -> VideoCodec {
        self.codec
    }

    pub fn profiles(&self) -> &[VideoCodecProfile] {
        &self.profiles
    }

    pub fn operations(&self) -> &[VideoCodecOperation] {
        &self.operations
    }

    pub const fn acceleration(&self) -> VideoAccelerationKind {
        self.acceleration
    }

    pub const fn e2ee_status(&self) -> VideoCodecE2eeStatus {
        self.e2ee_status
    }

    pub fn supports(&self, operation: VideoCodecOperation) -> bool {
        self.operations.contains(&operation)
    }
}

fn deduplicate<T>(items: impl IntoIterator<Item = T>) -> Box<[T]>
where
    T: Copy + PartialEq,
{
    let mut unique = Vec::new();
    for item in items {
        if !unique.contains(&item) {
            unique.push(item);
        }
    }
    unique.into_boxed_slice()
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum VideoCapabilityError {
    #[error("video codec implementation ID must not be empty")]
    EmptyImplementationId,
    #[error("video codec implementation display name must not be empty")]
    EmptyDisplayName,
    #[error("video codec capability must support at least one operation")]
    EmptyOperations,
    #[error("profile {profile:?} does not belong to codec {codec:?}")]
    ProfileCodecMismatch {
        codec: VideoCodec,
        profile: VideoCodecProfile,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capabilities_deduplicate_profiles_and_operations_stably() {
        let capability = VideoCodecCapability::new(
            VideoCodecImplementationId::new("linux.vaapi:renderD128").expect("valid ID"),
            "VAAPI hardware encoder",
            VideoCodec::H264,
            [
                VideoCodecProfile::H264Main,
                VideoCodecProfile::H264ConstrainedBaseline,
                VideoCodecProfile::H264Main,
            ],
            [VideoCodecOperation::Encode, VideoCodecOperation::Encode],
            VideoAccelerationKind::Hardware,
            VideoCodecE2eeStatus::Unverified,
        )
        .expect("valid capability");

        assert_eq!(
            capability.profiles(),
            &[
                VideoCodecProfile::H264Main,
                VideoCodecProfile::H264ConstrainedBaseline,
            ]
        );
        assert_eq!(capability.operations(), &[VideoCodecOperation::Encode]);
    }

    #[test]
    fn profile_mismatches_fail_closed() {
        let error = VideoCodecCapability::new(
            VideoCodecImplementationId::new("test.av1").expect("valid ID"),
            "Test AV1",
            VideoCodec::Av1,
            [VideoCodecProfile::H264Main],
            [VideoCodecOperation::Decode],
            VideoAccelerationKind::Software,
            VideoCodecE2eeStatus::Verified,
        )
        .expect_err("H.264 profile must not describe AV1");

        assert_eq!(
            error,
            VideoCapabilityError::ProfileCodecMismatch {
                codec: VideoCodec::Av1,
                profile: VideoCodecProfile::H264Main,
            }
        );
    }

    #[test]
    fn acceleration_and_codec_support_are_independent_facts() {
        let software_decoder = VideoCodecCapability::new(
            VideoCodecImplementationId::new("software.av1").expect("valid ID"),
            "Software AV1 decoder",
            VideoCodec::Av1,
            [VideoCodecProfile::Av1Profile0],
            [VideoCodecOperation::Decode],
            VideoAccelerationKind::Software,
            VideoCodecE2eeStatus::Verified,
        )
        .expect("valid capability");

        assert!(software_decoder.supports(VideoCodecOperation::Decode));
        assert_eq!(
            software_decoder.acceleration(),
            VideoAccelerationKind::Software
        );
    }
}

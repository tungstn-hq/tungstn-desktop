//! LiveKit adapters for Tungstn's portable native-media contracts.
//!
//! LiveKit SDK types terminate in this module. The video worker and the Electron-facing IPC
//! surface exchange only types from `tungstn-media`.

use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use livekit::{
    options::VideoCodec as LiveKitPublishCodec,
    prelude::LocalVideoTrack,
    webrtc::{
        video_frame::{EncodedFrameType as LiveKitFrameType, EncodedVideoCodec, EncodedVideoFrame},
        video_source::{
            RtcVideoSource, VideoResolution as LiveKitVideoResolution, native::NativeVideoSource,
        },
    },
};
use thiserror::Error;
use tungstn_media::{
    EncodedAccessUnit, EncodedFrameType, PublisherControlRequests, RateControlRequest, VideoCodec,
    VideoResolution,
};

/// A LiveKit pre-encoded source that accepts Tungstn's portable access units.
#[derive(Debug, Clone)]
pub struct LiveKitEncodedVideoSource {
    source: NativeVideoSource,
    subscription_keyframe_request: Arc<AtomicBool>,
}

impl LiveKitEncodedVideoSource {
    /// Construct a screen-share source using LiveKit's encoded-only path.
    ///
    /// Unlike the raw native source, this path does not synthesize black keepalive frames, and
    /// sets `is_screencast = true` so libwebrtc activates screenshare ALR probing and marks
    /// forwarded frames with `VideoContentType::SCREENSHARE`.
    pub fn new(initial_resolution: VideoResolution) -> Self {
        Self::new_with_options(initial_resolution, true)
    }

    /// Construct a pre-encoded source with an explicit `is_screencast` hint.
    pub fn new_with_options(initial_resolution: VideoResolution, is_screencast: bool) -> Self {
        Self {
            source: NativeVideoSource::new_encoded_with_options(
                to_livekit_resolution(initial_resolution),
                is_screencast,
            ),
            subscription_keyframe_request: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Create the LiveKit track that keeps this encoded source attached to a room publication.
    pub(crate) fn create_track(&self, name: &str) -> LocalVideoTrack {
        LocalVideoTrack::create_video_track(name, RtcVideoSource::Native(self.source.clone()))
    }

    /// Submit one complete access unit without copying its payload.
    pub fn capture(
        &self,
        access_unit: &EncodedAccessUnit,
    ) -> Result<(), LiveKitEncodedSourceError> {
        let timestamp_us = i64::try_from(access_unit.timestamp().as_micros())
            .map_err(|_| LiveKitEncodedSourceError::TimestampOutOfRange)?;
        let frame = EncodedVideoFrame {
            codec: to_livekit_codec(access_unit.codec()),
            payload: access_unit.payload(),
            timestamp_us,
            frame_type: to_livekit_frame_type(access_unit.frame_type()),
            resolution: to_livekit_resolution(access_unit.resolution()),
            frame_metadata: None,
        };

        if !self.source.capture_encoded_frame(&frame) {
            return Err(LiveKitEncodedSourceError::RejectedAccessUnit);
        }

        Ok(())
    }

    /// Collect and clear pending controls raised by LiveKit's pass-through encoder.
    ///
    /// Keyframe and rate-control requests can be returned together; neither request masks the
    /// other before they are forwarded to the video worker.
    pub fn take_control_requests(&self) -> PublisherControlRequests {
        let source_requested_keyframe = self.source.take_keyframe_request();
        let subscription_requested_keyframe = self
            .subscription_keyframe_request
            .swap(false, Ordering::AcqRel);
        let rate_control = self.source.take_rate_control_request().map(|request| {
            RateControlRequest::new(request.target_bitrate_bps, request.framerate_fps)
        });

        PublisherControlRequests::new(
            source_requested_keyframe || subscription_requested_keyframe,
            rate_control,
        )
    }

    /// Ask the external encoder for an IDR after LiveKit attaches a subscriber.
    ///
    /// The pass-through encoder still owns PLI/FIR recovery. This additional edge covers the
    /// subscription boundary itself, where LiveKit cannot synthesize an IDR from encoded input.
    pub(crate) fn request_subscription_keyframe(&self) {
        self.subscription_keyframe_request
            .store(true, Ordering::Release);
    }
}

pub(crate) const fn to_livekit_publish_codec(codec: VideoCodec) -> LiveKitPublishCodec {
    match codec {
        VideoCodec::H264 => LiveKitPublishCodec::H264,
        VideoCodec::H265 => LiveKitPublishCodec::H265,
        VideoCodec::Vp8 => LiveKitPublishCodec::VP8,
        VideoCodec::Vp9 => LiveKitPublishCodec::VP9,
        VideoCodec::Av1 => LiveKitPublishCodec::AV1,
    }
}

fn to_livekit_codec(codec: VideoCodec) -> EncodedVideoCodec {
    match codec {
        VideoCodec::H264 => EncodedVideoCodec::H264,
        VideoCodec::H265 => EncodedVideoCodec::H265,
        VideoCodec::Vp8 => EncodedVideoCodec::VP8,
        VideoCodec::Vp9 => EncodedVideoCodec::VP9,
        VideoCodec::Av1 => EncodedVideoCodec::AV1,
    }
}

fn to_livekit_frame_type(frame_type: EncodedFrameType) -> LiveKitFrameType {
    match frame_type {
        EncodedFrameType::Key => LiveKitFrameType::Key,
        EncodedFrameType::Delta => LiveKitFrameType::Delta,
    }
}

fn to_livekit_resolution(resolution: VideoResolution) -> LiveKitVideoResolution {
    LiveKitVideoResolution {
        width: resolution.width(),
        height: resolution.height(),
    }
}

#[derive(Debug, Error, Clone, Copy, PartialEq, Eq)]
pub enum LiveKitEncodedSourceError {
    #[error("media timestamp is outside LiveKit's signed microsecond range")]
    TimestampOutOfRange,
    #[error("LiveKit rejected the encoded access unit")]
    RejectedAccessUnit,
}

#[cfg(test)]
mod tests {
    use livekit::webrtc::video_frame::{EncodedFrameType as LiveKitFrameType, EncodedVideoCodec};
    use tungstn_media::{EncodedFrameType, VideoCodec, VideoResolution};

    use super::{
        LiveKitEncodedVideoSource, to_livekit_codec, to_livekit_frame_type, to_livekit_resolution,
    };

    #[test]
    fn constructs_livekit_encoded_only_source_without_pending_controls() {
        let resolution = VideoResolution::new(1920, 1080).expect("valid dimensions");
        let source = LiveKitEncodedVideoSource::new(resolution);
        let non_screencast = LiveKitEncodedVideoSource::new_with_options(resolution, false);

        assert!(source.take_control_requests().is_empty());
        assert!(non_screencast.take_control_requests().is_empty());
    }

    #[test]
    fn coalesces_subscription_keyframe_requests_until_the_capture_loop_takes_them() {
        let resolution = VideoResolution::new(1920, 1080).expect("valid dimensions");
        let source = LiveKitEncodedVideoSource::new(resolution);

        source.request_subscription_keyframe();
        source.request_subscription_keyframe();

        assert!(source.take_control_requests().force_keyframe());
        assert!(source.take_control_requests().is_empty());
    }

    #[test]
    fn maps_every_portable_codec_to_livekit() {
        for (codec, expected) in [
            (VideoCodec::H264, EncodedVideoCodec::H264),
            (VideoCodec::H265, EncodedVideoCodec::H265),
            (VideoCodec::Vp8, EncodedVideoCodec::VP8),
            (VideoCodec::Vp9, EncodedVideoCodec::VP9),
            (VideoCodec::Av1, EncodedVideoCodec::AV1),
        ] {
            assert_eq!(to_livekit_codec(codec), expected);
        }
    }

    #[test]
    fn maps_frame_metadata_without_sdk_types_leaking_into_contracts() {
        assert_eq!(
            to_livekit_frame_type(EncodedFrameType::Key),
            LiveKitFrameType::Key
        );
        assert_eq!(
            to_livekit_frame_type(EncodedFrameType::Delta),
            LiveKitFrameType::Delta
        );

        let resolution = VideoResolution::new(2560, 1440).expect("valid dimensions");
        let mapped = to_livekit_resolution(resolution);
        assert_eq!((mapped.width, mapped.height), (2560, 1440));
    }

    #[test]
    fn encoded_source_accepts_mid_stream_resolution_and_epoch_updates() {
        use tungstn_media::{CodecConfigEpoch, EncodedAccessUnit, MediaTimestamp};

        let initial = VideoResolution::new(1280, 720).expect("initial dimensions");
        let resized = VideoResolution::new(1600, 900).expect("resized dimensions");
        let source = LiveKitEncodedVideoSource::new(initial);

        let first = EncodedAccessUnit::new(
            VideoCodec::H264,
            vec![0x00, 0x00, 0x00, 0x01, 0x65, 0x88].into(),
            MediaTimestamp::from_micros(16_666),
            EncodedFrameType::Key,
            initial,
            CodecConfigEpoch::INITIAL,
        )
        .expect("initial keyframe");
        let second = EncodedAccessUnit::new(
            VideoCodec::H264,
            vec![0x00, 0x00, 0x00, 0x01, 0x65, 0x88].into(),
            MediaTimestamp::from_micros(33_333),
            EncodedFrameType::Key,
            resized,
            CodecConfigEpoch::new(1),
        )
        .expect("resized keyframe");

        assert_eq!(source.capture(&first), Ok(()));
        assert_eq!(source.capture(&second), Ok(()));
    }
}

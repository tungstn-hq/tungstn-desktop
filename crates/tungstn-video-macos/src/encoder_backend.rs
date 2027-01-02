//! Backend selection is local to the isolated capture worker. Native remains the
//! default until the opt-in FFmpeg backend has passed the parity gates.

use crate::{
    MacCaptureError,
    encoder::{EncoderConfig, EncoderOutput, NativeEncoder},
};
use objc2_core_foundation::CFRetained;
use objc2_core_video::{CVPixelBuffer, CVPixelBufferPool};
use std::sync::Arc;
use tungstn_media::{CodecConfigEpoch, ScreenShareStageTiming, codec::EncoderSession};

enum Backend {
    Native(NativeEncoder),
    #[cfg(feature = "ffmpeg-videotoolbox")]
    Ffmpeg(crate::ffmpeg::FfmpegEncoder),
}

pub(crate) struct Encoder {
    backend: Backend,
}

#[derive(Debug, PartialEq, Eq)]
enum Selection {
    Native,
    Ffmpeg,
}

fn selection(value: Option<&str>) -> Result<Selection, MacCaptureError> {
    match value {
        None | Some("native") => Ok(Selection::Native),
        Some("ffmpeg") => Ok(Selection::Ffmpeg),
        _ => Err(MacCaptureError::InvalidConfiguration),
    }
}

impl Encoder {
    pub(crate) fn open(
        config: EncoderConfig,
        output: Arc<EncoderOutput>,
        epoch: CodecConfigEpoch,
    ) -> Result<Self, MacCaptureError> {
        if !config.is_valid() {
            return Err(MacCaptureError::InvalidConfiguration);
        }
        let value = std::env::var("TUNGSTN_MACOS_ENCODER");
        let selected = match value {
            Ok(ref value) => selection(Some(value))?,
            Err(std::env::VarError::NotPresent) => selection(None)?,
            Err(_) => return Err(MacCaptureError::InvalidConfiguration),
        };
        let backend = match selected {
            Selection::Native => Backend::Native(NativeEncoder::open(config, output, epoch)?),
            Selection::Ffmpeg => {
                #[cfg(feature = "ffmpeg-videotoolbox")]
                {
                    Backend::Ffmpeg(crate::ffmpeg::FfmpegEncoder::open(config, output, epoch)?)
                }
                #[cfg(not(feature = "ffmpeg-videotoolbox"))]
                {
                    return Err(MacCaptureError::FfmpegNotBuilt);
                }
            }
        };
        Ok(Self { backend })
    }

    pub(crate) fn pixel_buffer_pool(
        &self,
    ) -> Result<CFRetained<CVPixelBufferPool>, MacCaptureError> {
        match &self.backend {
            Backend::Native(encoder) => encoder.pixel_buffer_pool(),
            #[cfg(feature = "ffmpeg-videotoolbox")]
            Backend::Ffmpeg(encoder) => Ok(encoder.pixel_buffer_pool()),
        }
    }
}

impl EncoderSession for Encoder {
    type Frame = CVPixelBuffer;
    type Error = MacCaptureError;

    fn config(&self) -> EncoderConfig {
        match &self.backend {
            Backend::Native(encoder) => encoder.config,
            #[cfg(feature = "ffmpeg-videotoolbox")]
            Backend::Ffmpeg(encoder) => encoder.config,
        }
    }

    fn implementation_id(&self) -> &str {
        match &self.backend {
            Backend::Native(encoder) => &encoder.implementation_id,
            #[cfg(feature = "ffmpeg-videotoolbox")]
            Backend::Ffmpeg(_) => "ffmpeg.h264_videotoolbox",
        }
    }

    fn set_rate(&mut self, bitrate: u64, fps: u32) -> Result<(), MacCaptureError> {
        match &mut self.backend {
            Backend::Native(encoder) => encoder.set_rate(bitrate, fps),
            #[cfg(feature = "ffmpeg-videotoolbox")]
            Backend::Ffmpeg(encoder) => encoder.set_rate(bitrate, fps),
        }
    }

    fn encode(
        &mut self,
        frame: &CVPixelBuffer,
        pts: u64,
        force: bool,
    ) -> Result<bool, MacCaptureError> {
        match &mut self.backend {
            Backend::Native(encoder) => encoder.encode(frame, pts, force),
            #[cfg(feature = "ffmpeg-videotoolbox")]
            Backend::Ffmpeg(encoder) => encoder.encode(frame, pts, force),
        }
    }

    fn complete(&self) -> Result<(), MacCaptureError> {
        match &self.backend {
            Backend::Native(encoder) => encoder.complete(),
            #[cfg(feature = "ffmpeg-videotoolbox")]
            Backend::Ffmpeg(encoder) => encoder.complete(),
        }
    }

    fn timings(&self) -> (ScreenShareStageTiming, ScreenShareStageTiming) {
        match &self.backend {
            Backend::Native(encoder) => encoder.timings(),
            #[cfg(feature = "ffmpeg-videotoolbox")]
            Backend::Ffmpeg(encoder) => encoder.timings(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migration_is_explicit_and_bad_configuration_does_not_silently_select_an_encoder() {
        assert_eq!(selection(None), Ok(Selection::Native));
        assert_eq!(selection(Some("native")), Ok(Selection::Native));
        assert_eq!(selection(Some("ffmpeg")), Ok(Selection::Ffmpeg));
        for value in ["", "auto", "FFmpeg", "ffmepg"] {
            assert_eq!(
                selection(Some(value)),
                Err(MacCaptureError::InvalidConfiguration)
            );
        }
    }
}

//! Platform adapter for the shared portable AV1 validator.
use super::BitstreamError;
use bytes::Bytes;
use tungstn_media::{VideoResolution, av1};

#[derive(Default)]
pub(crate) struct Av1Samples(av1::Av1Samples);
impl Av1Samples {
    pub(crate) fn access_unit(
        &mut self,
        sample: &[u8],
        configuration: Option<&[u8]>,
        keyframe: bool,
        resolution: VideoResolution,
    ) -> Result<(Bytes, bool), BitstreamError> {
        self.0
            .access_unit(sample, configuration, keyframe, resolution)
            .map_err(super::av1_error)
    }
}

//! Hardware capability probing for an NVENC device/context.

use tungstn_media::VideoCodec;

use crate::{
    NvencCapabilities,
    backend::{NvencBackend, SessionHandle},
    config::codec_and_profile_guids,
    error::NvencError,
    ffi::sys,
};

/// Per-codec capability facts queried on a live NVENC session.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct CodecCaps {
    pub(crate) async_encode_support: bool,
    pub(crate) dyn_bitrate_change: bool,
    pub(crate) cbr_supported: bool,
    pub(crate) min_width: u32,
    pub(crate) max_width: u32,
    pub(crate) min_height: u32,
    pub(crate) max_height: u32,
}

/// Probes hardware support for one specific codec on an already-opened NVENC session.
pub(crate) fn probe_codec_on_session(
    backend: &mut dyn NvencBackend,
    session: SessionHandle,
    encode_guids: &[sys::Guid],
    codec: VideoCodec,
) -> Result<Option<CodecCaps>, NvencError> {
    let (codec_guid, required_profile) = codec_and_profile_guids(codec)?;
    if !encode_guids.contains(&codec_guid) {
        return Ok(None);
    }

    let profiles = backend.get_encode_profile_guids(session, codec_guid)?;
    if !profiles.contains(&required_profile) {
        return Ok(None);
    }

    let formats = backend.get_input_formats(session, codec_guid)?;
    if !formats.contains(&sys::NV_ENC_BUFFER_FORMAT_NV12) {
        return Ok(None);
    }

    let rc_mask = backend.get_encode_caps(
        session,
        codec_guid,
        sys::NV_ENC_CAPS_SUPPORTED_RATECONTROL_MODES,
    )?;
    let cbr_supported = rc_mask_supports_cbr(rc_mask);

    let async_encode_support =
        backend.get_encode_caps(session, codec_guid, sys::NV_ENC_CAPS_ASYNC_ENCODE_SUPPORT)? > 0;
    let dyn_bitrate_change = backend.get_encode_caps(
        session,
        codec_guid,
        sys::NV_ENC_CAPS_SUPPORT_DYN_BITRATE_CHANGE,
    )? > 0;
    let min_width = backend
        .get_encode_caps(session, codec_guid, sys::NV_ENC_CAPS_WIDTH_MIN)?
        .max(0) as u32;
    let max_width = backend
        .get_encode_caps(session, codec_guid, sys::NV_ENC_CAPS_WIDTH_MAX)?
        .max(0) as u32;
    let min_height = backend
        .get_encode_caps(session, codec_guid, sys::NV_ENC_CAPS_HEIGHT_MIN)?
        .max(0) as u32;
    let max_height = backend
        .get_encode_caps(session, codec_guid, sys::NV_ENC_CAPS_HEIGHT_MAX)?
        .max(0) as u32;

    Ok(Some(CodecCaps {
        async_encode_support,
        dyn_bitrate_change,
        cbr_supported,
        min_width,
        max_width,
        min_height,
        max_height,
    }))
}

/// Probes all Tungstn-supported codecs (`H264`, `Av1`) on an opened temporary NVENC session.
///
/// The caller owns `session` and is responsible for destroying it after this function returns.
pub(crate) fn probe_capabilities_on_session(
    backend: &mut dyn NvencBackend,
    session: SessionHandle,
) -> Result<NvencCapabilities, NvencError> {
    let encode_guids = backend.get_encode_guids(session)?;
    let mut supported_codecs = Vec::new();
    let mut per_codec = Vec::new();

    for codec in [VideoCodec::H264, VideoCodec::Av1] {
        if let Some(caps) = probe_codec_on_session(backend, session, &encode_guids, codec)?
            && caps.cbr_supported
        {
            supported_codecs.push(codec);
            per_codec.push(caps);
        }
    }

    let Some(&primary) = per_codec.first() else {
        return Ok(NvencCapabilities {
            supported_codecs,
            async_encode_support: false,
            dyn_bitrate_change: false,
            cbr_supported: false,
            min_width: 0,
            max_width: 0,
            min_height: 0,
            max_height: 0,
        });
    };

    let async_encode_support = per_codec.iter().all(|c| c.async_encode_support);
    let dyn_bitrate_change = per_codec.iter().all(|c| c.dyn_bitrate_change);
    let cbr_supported = per_codec.iter().all(|c| c.cbr_supported);

    Ok(NvencCapabilities {
        supported_codecs,
        async_encode_support,
        dyn_bitrate_change,
        cbr_supported,
        min_width: primary.min_width,
        max_width: primary.max_width,
        min_height: primary.min_height,
        max_height: primary.max_height,
    })
}

/// Checks whether the bitmask returned by `NV_ENC_CAPS_SUPPORTED_RATECONTROL_MODES` includes
/// `NV_ENC_PARAMS_RC_CBR` (`0x2`).
///
/// Per `nvEncodeAPI.h`, `NV_ENC_PARAMS_RC_MODE` enum values (`VBR = 0x1`, `CBR = 0x2`) are
/// already bitmask flags rather than shift indices.
pub(crate) const fn rc_mask_supports_cbr(rc_mask: i32) -> bool {
    (rc_mask & (sys::NV_ENC_PARAMS_RC_CBR as i32)) != 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rate_control_mask_tests_cbr_flag_directly() {
        // Real hardware (e.g. RTX 3060 / Driver 590.44.01) returns 0x3 = VBR (0x1) | CBR (0x2).
        assert!(rc_mask_supports_cbr(0x3));
        assert!(rc_mask_supports_cbr(sys::NV_ENC_PARAMS_RC_CBR as i32));
        // VBR-only (0x1), empty (0x0), or legacy shifted bit (0x4) must NOT report CBR support.
        assert!(!rc_mask_supports_cbr(sys::NV_ENC_PARAMS_RC_VBR as i32));
        assert!(!rc_mask_supports_cbr(0x0));
        assert!(!rc_mask_supports_cbr(0x4));
    }
}

//! Safe heap-allocated builders for NVENC initialization, reconfiguration, and per-frame params.

use tungstn_media::VideoCodec;

use crate::{
    NvencSessionConfig,
    backend::{BitstreamHandle, EventHandle, MappedHandle},
    error::NvencError,
    ffi::{copy_pod, sys, zero_pod},
    rate_control::{PresetSelection, RateControlValues, fps_fraction},
};

/// Returns the NVENC codec GUID and required profile GUID for a supported [`VideoCodec`].
pub(crate) fn codec_and_profile_guids(
    codec: VideoCodec,
) -> Result<(sys::Guid, sys::Guid), NvencError> {
    match codec {
        VideoCodec::H264 => Ok((
            sys::NV_ENC_CODEC_H264_GUID,
            sys::NV_ENC_H264_PROFILE_BASELINE_GUID,
        )),
        VideoCodec::Av1 => Ok((
            sys::NV_ENC_CODEC_AV1_GUID,
            sys::NV_ENC_AV1_PROFILE_MAIN_GUID,
        )),
        _ => Err(NvencError::UnsupportedCodec),
    }
}

/// Applies Tungstn's reconciled CBR/VBV/AQ/GOP and codec-specific WebRTC contract fields onto
/// heap-allocated `NV_ENC_CONFIG` and `NV_ENC_INITIALIZE_PARAMS` seeded from `preset_cfg`.
pub(crate) fn populate_init_structs(
    session_config: &NvencSessionConfig,
    preset: PresetSelection,
    rate: RateControlValues,
    use_async: bool,
    preset_cfg: &sys::NV_ENC_CONFIG,
    encode_config: &mut sys::NV_ENC_CONFIG,
    init_params: &mut sys::NV_ENC_INITIALIZE_PARAMS,
) -> Result<(), NvencError> {
    let (codec_guid, profile_guid) = codec_and_profile_guids(session_config.codec)?;
    let (fps_num, fps_den) = fps_fraction(session_config.initial_fps_millihertz);
    let width = session_config.resolution.width();
    let height = session_config.resolution.height();

    copy_pod(encode_config, preset_cfg);
    encode_config.version = sys::NV_ENC_CONFIG_VER;
    encode_config.profileGUID = profile_guid;
    encode_config.gopLength = sys::NVENC_INFINITE_GOPLENGTH;
    encode_config.frameIntervalP = 1;
    encode_config.monoChromeEncoding = 0;
    encode_config.frameFieldMode = sys::NV_ENC_PARAMS_FRAME_FIELD_MODE_FRAME;
    encode_config.mvPrecision = sys::NV_ENC_MV_PRECISION_QUARTER_PEL;

    apply_rate_control_base(
        &mut encode_config.rcParams,
        session_config.codec,
        preset,
        rate,
    );

    match session_config.codec {
        VideoCodec::H264 => {
            configure_h264(encode_config.encodeCodecConfig.h264_mut(), fps_num, fps_den);
        }
        VideoCodec::Av1 => {
            configure_av1(encode_config.encodeCodecConfig.av1_mut());
        }
        _ => return Err(NvencError::UnsupportedCodec),
    }

    zero_pod(init_params);
    init_params.version = sys::NV_ENC_INITIALIZE_PARAMS_VER;
    init_params.encodeGUID = codec_guid;
    init_params.presetGUID = preset.preset_guid;
    init_params.encodeWidth = width;
    init_params.encodeHeight = height;
    init_params.darWidth = width;
    init_params.darHeight = height;
    init_params.frameRateNum = fps_num;
    init_params.frameRateDen = fps_den;
    init_params.enableEncodeAsync = u32::from(use_async);
    init_params.enablePTD = 1;
    init_params.bitfields = 0;
    init_params.maxEncodeWidth = width;
    init_params.maxEncodeHeight = height;
    init_params.tuningInfo = preset.tuning_info;
    init_params.bufferFormat = sys::NV_ENC_BUFFER_FORMAT_UNDEFINED;

    Ok(())
}

fn apply_rate_control_base(
    rc: &mut sys::NV_ENC_RC_PARAMS,
    codec: VideoCodec,
    preset: PresetSelection,
    rate: RateControlValues,
) {
    rc.version = sys::NV_ENC_RC_PARAMS_VER;
    rc.rateControlMode = sys::NV_ENC_PARAMS_RC_CBR;
    rc.averageBitRate = rate.average_bitrate;
    rc.maxBitRate = rate.max_bitrate;
    rc.vbvBufferSize = rate.vbv_buffer_size;
    rc.vbvInitialDelay = rate.vbv_initial_delay;
    rc.multiPass = preset.multi_pass;
    rc.lookaheadDepth = 0;
    rc.qpMapMode = sys::NV_ENC_QP_MAP_DISABLED;

    rc.set_flag(sys::RC_FLAG_ENABLE_LOOKAHEAD, false);
    rc.set_flag(sys::RC_FLAG_ENABLE_EXT_LOOKAHEAD, false);
    rc.set_flag(sys::RC_FLAG_ZERO_REORDER_DELAY, true);
    rc.set_flag(sys::RC_FLAG_STRICT_GOP_TARGET, true);
    rc.set_flag(sys::RC_FLAG_ENABLE_AQ, preset.enable_spatial_aq);
    rc.set_aq_strength(if preset.enable_spatial_aq { 8 } else { 0 });
    rc.set_flag(sys::RC_FLAG_ENABLE_TEMPORAL_AQ, false);
    rc.set_flag(sys::RC_FLAG_ENABLE_NON_REF_P, false);
    rc.set_flag(sys::RC_FLAG_ENABLE_INITIAL_RC_QP, false);
    rc.set_flag(sys::RC_FLAG_ENABLE_MAX_QP, false);

    match codec {
        VideoCodec::H264 => {
            rc.set_flag(sys::RC_FLAG_ENABLE_MIN_QP, true);
            rc.minQP = sys::NV_ENC_QP {
                qpInterP: 18,
                qpInterB: 18,
                qpIntra: 18,
            };
        }
        _ => {
            rc.set_flag(sys::RC_FLAG_ENABLE_MIN_QP, false);
            rc.minQP = sys::NV_ENC_QP::default();
        }
    }
}

fn configure_h264(h264: &mut sys::NV_ENC_CONFIG_H264, fps_num: u32, fps_den: u32) {
    h264.set_flag(sys::H264_FLAG_ENABLE_TEMPORAL_SVC, false);
    h264.set_flag(sys::H264_FLAG_HIERARCHICAL_P, false);
    h264.set_flag(sys::H264_FLAG_HIERARCHICAL_B, false);
    h264.set_flag(sys::H264_FLAG_OUTPUT_AUD, false);
    h264.set_flag(sys::H264_FLAG_DISABLE_SPSPPS, false);
    h264.set_flag(sys::H264_FLAG_REPEAT_SPSPPS, true);
    h264.set_flag(sys::H264_FLAG_ENABLE_CONSTRAINED_ENCODING, false);
    h264.set_flag(sys::H264_FLAG_ENABLE_FILLER_DATA, false);

    h264.level = sys::NV_ENC_LEVEL_AUTOSELECT;
    h264.idrPeriod = sys::NVENC_INFINITE_GOPLENGTH;
    h264.separateColourPlaneFlag = 0;
    h264.numTemporalLayers = 0;
    h264.maxTemporalLayers = 0;
    h264.adaptiveTransformMode = sys::NV_ENC_H264_ADAPTIVE_TRANSFORM_DISABLE;
    h264.fmoMode = sys::NV_ENC_H264_FMO_DISABLE;
    h264.bdirectMode = sys::NV_ENC_H264_BDIRECT_MODE_DISABLE;
    h264.entropyCodingMode = sys::NV_ENC_H264_ENTROPY_CODING_MODE_CAVLC;
    h264.sliceMode = 0;
    h264.sliceModeData = 0;
    h264.chromaFormatIDC = 1;
    h264.useBFramesAsRef = sys::NV_ENC_BFRAME_REF_MODE_DISABLED;

    let vui = &mut h264.h264VUIParameters;
    vui.videoSignalTypePresentFlag = 1;
    vui.videoFormat = sys::NV_ENC_VUI_VIDEO_FORMAT_UNSPECIFIED;
    vui.videoFullRangeFlag = 0;
    vui.colourDescriptionPresentFlag = 1;
    vui.colourPrimaries = sys::NV_ENC_VUI_COLOR_PRIMARIES_BT709;
    vui.transferCharacteristics = sys::NV_ENC_VUI_TRANSFER_CHARACTERISTIC_BT709;
    vui.colourMatrix = sys::NV_ENC_VUI_MATRIX_COEFFS_BT709;
    vui.timingInfoPresentFlag = 1;
    vui.numUnitInTicks = fps_den;
    vui.timeScale = fps_num.saturating_mul(2);
}

fn configure_av1(av1: &mut sys::NV_ENC_CONFIG_AV1) {
    av1.level = sys::NV_ENC_LEVEL_AV1_AUTOSELECT;
    av1.tier = sys::NV_ENC_TIER_AV1_0;
    av1.minPartSize = sys::NV_ENC_AV1_PART_SIZE_AUTOSELECT;
    av1.maxPartSize = sys::NV_ENC_AV1_PART_SIZE_AUTOSELECT;

    av1.set_flag(sys::AV1_FLAG_OUTPUT_ANNEX_B, false);
    av1.set_flag(sys::AV1_FLAG_ENABLE_TIMING_INFO, false);
    av1.set_flag(sys::AV1_FLAG_ENABLE_DECODER_MODEL_INFO, false);
    av1.set_flag(sys::AV1_FLAG_ENABLE_FRAME_ID_NUMBERS, false);
    av1.set_flag(sys::AV1_FLAG_DISABLE_SEQ_HDR, false);
    av1.set_flag(sys::AV1_FLAG_REPEAT_SEQ_HDR, true);
    av1.set_flag(sys::AV1_FLAG_ENABLE_INTRA_REFRESH, false);
    av1.set_chroma_format_idc(1);
    av1.set_flag(sys::AV1_FLAG_ENABLE_BITSTREAM_PADDING, false);
    av1.set_flag(sys::AV1_FLAG_ENABLE_CUSTOM_TILE_CONFIG, false);
    av1.set_flag(sys::AV1_FLAG_ENABLE_FILM_GRAIN_PARAMS, false);
    av1.set_input_bit_depth_minus8(0);
    av1.set_pixel_bit_depth_minus8(0);

    av1.idrPeriod = sys::NVENC_INFINITE_GOPLENGTH;
    av1.maxTemporalLayersMinus1 = 0;
    av1.colorPrimaries = sys::NV_ENC_VUI_COLOR_PRIMARIES_BT709;
    av1.transferCharacteristics = sys::NV_ENC_VUI_TRANSFER_CHARACTERISTIC_BT709;
    av1.matrixCoefficients = sys::NV_ENC_VUI_MATRIX_COEFFS_BT709;
    av1.colorRange = 0;
    av1.chromaSamplePosition = 0;
    av1.useBFramesAsRef = sys::NV_ENC_BFRAME_REF_MODE_DISABLED;
}

/// Applies updated CBR rate/VBV parameters for zero-IDR dynamic reconfiguration without changing
/// `frameRateNum` or `frameRateDen`.
pub(crate) fn populate_reconfigure_structs(
    rate: RateControlValues,
    init_params: &sys::NV_ENC_INITIALIZE_PARAMS,
    encode_config: &mut sys::NV_ENC_CONFIG,
    reconfig_params: &mut sys::NV_ENC_RECONFIGURE_PARAMS,
) {
    encode_config.rcParams.averageBitRate = rate.average_bitrate;
    encode_config.rcParams.maxBitRate = rate.max_bitrate;
    encode_config.rcParams.vbvBufferSize = rate.vbv_buffer_size;
    encode_config.rcParams.vbvInitialDelay = rate.vbv_initial_delay;

    zero_pod(reconfig_params);
    reconfig_params.version = sys::NV_ENC_RECONFIGURE_PARAMS_VER;
    copy_pod(&mut reconfig_params.reInitEncodeParams, init_params);
    // Explicitly zero resetEncoder (bit 0) and forceIDR (bit 1).
    reconfig_params.bitfields &= !(sys::RECONF_FLAG_RESET_ENCODER | sys::RECONF_FLAG_FORCE_IDR);
}

/// Populates per-picture submission parameters for a single NV12 frame.
#[allow(
    clippy::too_many_arguments,
    reason = "single-struct population helper mirroring NV_ENC_PIC_PARAMS fields"
)]
pub(crate) fn populate_pic_params(
    pic_params: &mut sys::NV_ENC_PIC_PARAMS,
    width: u32,
    height: u32,
    pitch: u32,
    frame_idx: u32,
    timestamp_us: u64,
    force_idr: bool,
    input_buffer: MappedHandle,
    buffer_fmt: u32,
    output_bitstream: BitstreamHandle,
    completion_event: Option<EventHandle>,
) {
    zero_pod(pic_params);
    pic_params.version = sys::NV_ENC_PIC_PARAMS_VER;
    pic_params.inputWidth = width;
    pic_params.inputHeight = height;
    pic_params.inputPitch = if pitch == 0 { width } else { pitch };
    pic_params.encodePicFlags = if force_idr {
        sys::NV_ENC_PIC_FLAG_FORCEIDR | sys::NV_ENC_PIC_FLAG_OUTPUT_SPSPPS
    } else {
        0
    };
    pic_params.frameIdx = frame_idx;
    pic_params.inputTimeStamp = timestamp_us;
    pic_params.inputDuration = 0;
    pic_params.inputBuffer = input_buffer.as_ptr();
    pic_params.outputBitstream = output_bitstream.as_ptr();
    pic_params.completionEvent = completion_event
        .map(EventHandle::as_ptr)
        .unwrap_or(std::ptr::null_mut());
    pic_params.bufferFmt = buffer_fmt;
    pic_params.pictureStruct = sys::NV_ENC_PIC_STRUCT_FRAME;
    pic_params.pictureType = sys::NV_ENC_PIC_TYPE_UNKNOWN;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        NvencBufferFormat,
        ffi::boxed_zeroed,
        rate_control::{compute_rate_control, select_preset_plan},
    };
    use tungstn_media::VideoResolution;

    #[test]
    fn h264_config_enforces_constrained_baseline_cbr_aq_and_bt709_vui() {
        let res = VideoResolution::new(2560, 1440).expect("1440p");
        let session_cfg = NvencSessionConfig {
            codec: VideoCodec::H264,
            resolution: res,
            initial_bitrate_bps: 20_000_000,
            initial_fps_millihertz: 60_000,
            enable_async_events: true,
            buffer_format: NvencBufferFormat::Nv12,
        };
        let preset = select_preset_plan(res, 60_000).primary;
        let rate = compute_rate_control(20_000_000, 60_000, 60_000).expect("rate");
        let preset_cfg = boxed_zeroed::<sys::NV_ENC_CONFIG>();
        let mut enc_cfg = boxed_zeroed::<sys::NV_ENC_CONFIG>();
        let mut init_params = boxed_zeroed::<sys::NV_ENC_INITIALIZE_PARAMS>();

        populate_init_structs(
            &session_cfg,
            preset,
            rate,
            true,
            &preset_cfg,
            &mut enc_cfg,
            &mut init_params,
        )
        .expect("populate");

        assert_eq!(enc_cfg.version, sys::NV_ENC_CONFIG_VER);
        assert_eq!(enc_cfg.profileGUID, sys::NV_ENC_H264_PROFILE_BASELINE_GUID);
        assert_eq!(enc_cfg.gopLength, sys::NVENC_INFINITE_GOPLENGTH);
        assert_eq!(enc_cfg.frameIntervalP, 1);

        let rc = &enc_cfg.rcParams;
        assert_eq!(rc.rateControlMode, sys::NV_ENC_PARAMS_RC_CBR);
        assert_eq!(rc.averageBitRate, 19_000_000);
        assert_eq!(rc.vbvBufferSize, 2_850_000);
        assert_eq!(rc.vbvInitialDelay, 2_565_000);
        assert_eq!(rc.multiPass, sys::NV_ENC_TWO_PASS_QUARTER_RESOLUTION);
        assert_ne!(rc.bitfields & sys::RC_FLAG_ENABLE_MIN_QP, 0);
        assert_eq!(rc.bitfields & sys::RC_FLAG_ENABLE_MAX_QP, 0);
        assert_ne!(rc.bitfields & sys::RC_FLAG_ENABLE_AQ, 0);
        assert_eq!(rc.bitfields & sys::RC_FLAG_ENABLE_TEMPORAL_AQ, 0);
        assert_eq!(rc.bitfields & sys::RC_FLAG_ENABLE_LOOKAHEAD, 0);
        assert_ne!(rc.bitfields & sys::RC_FLAG_ZERO_REORDER_DELAY, 0);
        assert_ne!(rc.bitfields & sys::RC_FLAG_STRICT_GOP_TARGET, 0);
        assert_eq!(
            (rc.bitfields & sys::RC_FLAG_AQ_STRENGTH_MASK) >> sys::RC_FLAG_AQ_STRENGTH_SHIFT,
            8
        );
        assert_eq!(rc.minQP.qpInterP, 18);
        assert_eq!(rc.minQP.qpIntra, 18);

        let h264 = enc_cfg.encodeCodecConfig.h264();
        assert_eq!(h264.idrPeriod, sys::NVENC_INFINITE_GOPLENGTH);
        assert_eq!(h264.chromaFormatIDC, 1);
        assert_eq!(
            h264.entropyCodingMode,
            sys::NV_ENC_H264_ENTROPY_CODING_MODE_CAVLC
        );
        assert_eq!(h264.fmoMode, sys::NV_ENC_H264_FMO_DISABLE);
        assert_eq!(h264.sliceMode, 0);
        assert_ne!(h264.bitfields & sys::H264_FLAG_REPEAT_SPSPPS, 0);
        assert_eq!(h264.bitfields & sys::H264_FLAG_DISABLE_SPSPPS, 0);
        assert_eq!(h264.bitfields & sys::H264_FLAG_OUTPUT_AUD, 0);
        assert_eq!(h264.bitfields & sys::H264_FLAG_ENABLE_FILLER_DATA, 0);
        assert_eq!(h264.h264VUIParameters.videoFullRangeFlag, 0);
        assert_eq!(
            h264.h264VUIParameters.colourPrimaries,
            sys::NV_ENC_VUI_COLOR_PRIMARIES_BT709
        );
        assert_eq!(h264.h264VUIParameters.timingInfoPresentFlag, 1);
        assert_eq!(h264.h264VUIParameters.numUnitInTicks, 1);
        assert_eq!(h264.h264VUIParameters.timeScale, 120);

        assert_eq!(init_params.frameRateNum, 60);
        assert_eq!(init_params.frameRateDen, 1);
        assert_eq!(init_params.enableEncodeAsync, 1);
        assert_eq!(init_params.enablePTD, 1);
    }

    #[test]
    fn av1_config_enforces_profile0_8bit_420_low_overhead_and_bt709() {
        let res = VideoResolution::new(1920, 1080).expect("1080p");
        let session_cfg = NvencSessionConfig {
            codec: VideoCodec::Av1,
            resolution: res,
            initial_bitrate_bps: 12_000_000,
            initial_fps_millihertz: 60_000,
            enable_async_events: false,
            buffer_format: NvencBufferFormat::Nv12,
        };
        let preset = select_preset_plan(res, 60_000).primary;
        let rate = compute_rate_control(12_000_000, 60_000, 60_000).expect("rate");
        let preset_cfg = boxed_zeroed::<sys::NV_ENC_CONFIG>();
        let mut enc_cfg = boxed_zeroed::<sys::NV_ENC_CONFIG>();
        let mut init_params = boxed_zeroed::<sys::NV_ENC_INITIALIZE_PARAMS>();

        populate_init_structs(
            &session_cfg,
            preset,
            rate,
            false,
            &preset_cfg,
            &mut enc_cfg,
            &mut init_params,
        )
        .expect("populate");

        assert_eq!(enc_cfg.profileGUID, sys::NV_ENC_AV1_PROFILE_MAIN_GUID);
        assert_eq!(enc_cfg.rcParams.bitfields & sys::RC_FLAG_ENABLE_MIN_QP, 0);
        assert_eq!(enc_cfg.rcParams.bitfields & sys::RC_FLAG_ENABLE_MAX_QP, 0);

        let av1 = enc_cfg.encodeCodecConfig.av1();
        assert_eq!(av1.level, sys::NV_ENC_LEVEL_AV1_AUTOSELECT);
        assert_eq!(av1.idrPeriod, sys::NVENC_INFINITE_GOPLENGTH);
        assert_eq!(av1.bitfields & sys::AV1_FLAG_OUTPUT_ANNEX_B, 0);
        assert_ne!(av1.bitfields & sys::AV1_FLAG_REPEAT_SEQ_HDR, 0);
        assert_eq!(av1.bitfields & sys::AV1_FLAG_DISABLE_SEQ_HDR, 0);
        assert_eq!(av1.bitfields & sys::AV1_FLAG_ENABLE_TIMING_INFO, 0);
        assert_eq!(av1.bitfields & sys::AV1_FLAG_ENABLE_DECODER_MODEL_INFO, 0);
        assert_eq!(av1.bitfields & sys::AV1_FLAG_ENABLE_BITSTREAM_PADDING, 0);
        assert_eq!(
            (av1.bitfields & sys::AV1_FLAG_CHROMA_FORMAT_MASK) >> sys::AV1_FLAG_CHROMA_FORMAT_SHIFT,
            1
        );
        assert_eq!(av1.bitfields & sys::AV1_FLAG_INPUT_BIT_DEPTH_MASK, 0);
        assert_eq!(av1.bitfields & sys::AV1_FLAG_PIXEL_BIT_DEPTH_MASK, 0);
        assert_eq!(av1.colorPrimaries, sys::NV_ENC_VUI_COLOR_PRIMARIES_BT709);
        assert_eq!(
            av1.transferCharacteristics,
            sys::NV_ENC_VUI_TRANSFER_CHARACTERISTIC_BT709
        );
        assert_eq!(av1.matrixCoefficients, sys::NV_ENC_VUI_MATRIX_COEFFS_BT709);
        assert_eq!(av1.colorRange, 0);
        assert_eq!(init_params.darWidth, 1920);
        assert_eq!(init_params.darHeight, 1080);
    }
}

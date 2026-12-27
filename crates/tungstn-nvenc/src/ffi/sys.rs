//! Exact NVENC API 12.1 C ABI structures, GUIDs, constants, version macros, and layout assertions.
//!
//! Derived strictly from the pinned MIT-licensed `nv-codec-headers` (`n12.1.14.0`, commit
//! `7c8e7fc751f803c672b42c37d9199c8a4f98b327`) `ffnvcodec/nvEncodeAPI.h`.

#![allow(
    non_camel_case_types,
    non_snake_case,
    dead_code,
    clippy::upper_case_acronyms,
    reason = "exact C ABI field and constant names from pinned MIT nv-codec-headers nvEncodeAPI.h v12.1"
)]

use std::{
    ffi::{c_char, c_int, c_void},
    mem::{align_of, offset_of, size_of},
};

use super::Zeroable;

pub(crate) const NVENCAPI_MAJOR_VERSION: u32 = 12;
pub(crate) const NVENCAPI_MINOR_VERSION: u32 = 1;
pub(crate) const NVENCAPI_VERSION: u32 = NVENCAPI_MAJOR_VERSION | (NVENCAPI_MINOR_VERSION << 24);
/// Minimum packed version returned by `NvEncodeAPIGetMaxSupportedVersion` for API 12.1 (`0xC1`).
pub(crate) const MIN_DRIVER_MAX_VERSION: u32 =
    (NVENCAPI_MAJOR_VERSION << 4) | NVENCAPI_MINOR_VERSION;

pub(crate) const fn nvencapi_struct_version(ver: u32) -> u32 {
    NVENCAPI_VERSION | (ver << 16) | (0x7 << 28)
}

pub(crate) const NV_ENCODE_API_FUNCTION_LIST_VER: u32 = nvencapi_struct_version(2);
pub(crate) const NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER: u32 = nvencapi_struct_version(1);
pub(crate) const NV_ENC_CAPS_PARAM_VER: u32 = nvencapi_struct_version(1);
pub(crate) const NV_ENC_PRESET_CONFIG_VER: u32 = nvencapi_struct_version(4) | (1u32 << 31);
pub(crate) const NV_ENC_CONFIG_VER: u32 = nvencapi_struct_version(8) | (1u32 << 31);
pub(crate) const NV_ENC_RC_PARAMS_VER: u32 = nvencapi_struct_version(1);
pub(crate) const NV_ENC_INITIALIZE_PARAMS_VER: u32 = nvencapi_struct_version(6) | (1u32 << 31);
pub(crate) const NV_ENC_RECONFIGURE_PARAMS_VER: u32 = nvencapi_struct_version(1) | (1u32 << 31);
pub(crate) const NV_ENC_CREATE_BITSTREAM_BUFFER_VER: u32 = nvencapi_struct_version(1);
pub(crate) const NV_ENC_REGISTER_RESOURCE_VER: u32 = nvencapi_struct_version(4);
pub(crate) const NV_ENC_MAP_INPUT_RESOURCE_VER: u32 = nvencapi_struct_version(4);
pub(crate) const NV_ENC_PIC_PARAMS_VER: u32 = nvencapi_struct_version(6) | (1u32 << 31);
pub(crate) const NV_ENC_LOCK_BITSTREAM_VER: u32 = nvencapi_struct_version(1) | (1u32 << 31);
pub(crate) const NV_ENC_EVENT_PARAMS_VER: u32 = nvencapi_struct_version(1);

pub(crate) const NVENC_INFINITE_GOPLENGTH: u32 = 0xffff_ffff;

/// C ABI `GUID` matching Win32 / `nvEncodeAPI.h`.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Guid {
    pub data1: u32,
    pub data2: u16,
    pub data3: u16,
    pub data4: [u8; 8],
}

// Codec GUIDs
pub(crate) const NV_ENC_CODEC_H264_GUID: Guid = Guid {
    data1: 0x6bc8_2762,
    data2: 0x4e63,
    data3: 0x4ca4,
    data4: [0xaa, 0x85, 0x1e, 0x50, 0xf3, 0x21, 0xf6, 0xbf],
};
pub(crate) const NV_ENC_CODEC_AV1_GUID: Guid = Guid {
    data1: 0x0a35_2289,
    data2: 0x0aa7,
    data3: 0x4759,
    data4: [0x86, 0x2d, 0x5d, 0x15, 0xcd, 0x16, 0xd2, 0x54],
};

// Profile GUIDs
pub(crate) const NV_ENC_H264_PROFILE_BASELINE_GUID: Guid = Guid {
    data1: 0x0727_bcaa,
    data2: 0x78c4,
    data3: 0x4c83,
    data4: [0x8c, 0x2f, 0xef, 0x3d, 0xff, 0x26, 0x7c, 0x6a],
};
pub(crate) const NV_ENC_AV1_PROFILE_MAIN_GUID: Guid = Guid {
    data1: 0x5f2a_39f5,
    data2: 0xf14e,
    data3: 0x4f95,
    data4: [0x9a, 0x9e, 0xb7, 0x6d, 0x56, 0x8f, 0xcf, 0x97],
};

// Preset GUIDs (P1..P4)
pub(crate) const NV_ENC_PRESET_P1_GUID: Guid = Guid {
    data1: 0xfc0a_8d3e,
    data2: 0x45f8,
    data3: 0x4cf8,
    data4: [0x80, 0xc7, 0x29, 0x88, 0x71, 0x59, 0x0e, 0xbf],
};
pub(crate) const NV_ENC_PRESET_P2_GUID: Guid = Guid {
    data1: 0xf581_cfb8,
    data2: 0x88d6,
    data3: 0x4381,
    data4: [0x93, 0xf0, 0xdf, 0x13, 0xf9, 0xc2, 0x7d, 0xab],
};
pub(crate) const NV_ENC_PRESET_P3_GUID: Guid = Guid {
    data1: 0x3685_0110,
    data2: 0x3a07,
    data3: 0x441f,
    data4: [0x94, 0xd5, 0x36, 0x70, 0x63, 0x1f, 0x91, 0xf6],
};
pub(crate) const NV_ENC_PRESET_P4_GUID: Guid = Guid {
    data1: 0x90a7_b826,
    data2: 0xdf06,
    data3: 0x4862,
    data4: [0xb9, 0xd2, 0xcd, 0x6d, 0x73, 0xa0, 0x86, 0x81],
};

// NVENCSTATUS values
pub(crate) type NVENCSTATUS = u32;
pub(crate) const NV_ENC_SUCCESS: u32 = 0;
pub(crate) const NV_ENC_ERR_NO_ENCODE_DEVICE: u32 = 1;
pub(crate) const NV_ENC_ERR_UNSUPPORTED_DEVICE: u32 = 2;
pub(crate) const NV_ENC_ERR_INVALID_ENCODERDEVICE: u32 = 3;
pub(crate) const NV_ENC_ERR_INVALID_DEVICE: u32 = 4;
pub(crate) const NV_ENC_ERR_DEVICE_NOT_EXIST: u32 = 5;
pub(crate) const NV_ENC_ERR_INVALID_PTR: u32 = 6;
pub(crate) const NV_ENC_ERR_INVALID_EVENT: u32 = 7;
pub(crate) const NV_ENC_ERR_INVALID_PARAM: u32 = 8;
pub(crate) const NV_ENC_ERR_INVALID_CALL: u32 = 9;
pub(crate) const NV_ENC_ERR_OUT_OF_MEMORY: u32 = 10;
pub(crate) const NV_ENC_ERR_ENCODER_NOT_INITIALIZED: u32 = 11;
pub(crate) const NV_ENC_ERR_UNSUPPORTED_PARAM: u32 = 12;
pub(crate) const NV_ENC_ERR_LOCK_BUSY: u32 = 13;
pub(crate) const NV_ENC_ERR_NOT_ENOUGH_BUFFER: u32 = 14;
pub(crate) const NV_ENC_ERR_INVALID_VERSION: u32 = 15;
pub(crate) const NV_ENC_ERR_MAP_FAILED: u32 = 16;
pub(crate) const NV_ENC_ERR_NEED_MORE_INPUT: u32 = 17;
pub(crate) const NV_ENC_ERR_ENCODER_BUSY: u32 = 18;
pub(crate) const NV_ENC_ERR_EVENT_NOT_REGISTERD: u32 = 19;
pub(crate) const NV_ENC_ERR_GENERIC: u32 = 20;
pub(crate) const NV_ENC_ERR_INCOMPATIBLE_CLIENT_KEY: u32 = 21;
pub(crate) const NV_ENC_ERR_UNIMPLEMENTED: u32 = 22;
pub(crate) const NV_ENC_ERR_RESOURCE_REGISTER_FAILED: u32 = 23;
pub(crate) const NV_ENC_ERR_RESOURCE_NOT_REGISTERED: u32 = 24;
pub(crate) const NV_ENC_ERR_RESOURCE_NOT_MAPPED: u32 = 25;
pub(crate) const NV_ENC_ERR_NEED_MORE_OUTPUT: u32 = 26;

// Device / Resource / Usage / BufferFormat enums
pub(crate) const NV_ENC_DEVICE_TYPE_DIRECTX: u32 = 0x0;
pub(crate) const NV_ENC_DEVICE_TYPE_CUDA: u32 = 0x1;

pub(crate) const NV_ENC_INPUT_RESOURCE_TYPE_DIRECTX: u32 = 0x0;
pub(crate) const NV_ENC_INPUT_RESOURCE_TYPE_CUDADEVICEPTR: u32 = 0x1;

pub(crate) const NV_ENC_INPUT_IMAGE: u32 = 0x0;

pub(crate) const NV_ENC_BUFFER_FORMAT_UNDEFINED: u32 = 0x0000_0000;
pub(crate) const NV_ENC_BUFFER_FORMAT_NV12: u32 = 0x0000_0001;

// Frame/Field, RC, MultiPass, Tuning, Level, PicStruct, PicType, PicFlags, Entropy, FMO, etc.
pub(crate) const NV_ENC_PARAMS_FRAME_FIELD_MODE_FRAME: u32 = 0x01;
pub(crate) const NV_ENC_PARAMS_RC_CONSTQP: u32 = 0x0;
pub(crate) const NV_ENC_PARAMS_RC_VBR: u32 = 0x1;
pub(crate) const NV_ENC_PARAMS_RC_CBR: u32 = 0x2;

pub(crate) const NV_ENC_MULTI_PASS_DISABLED: u32 = 0x0;
pub(crate) const NV_ENC_TWO_PASS_QUARTER_RESOLUTION: u32 = 0x1;

pub(crate) const NV_ENC_TUNING_INFO_LOW_LATENCY: u32 = 2;
pub(crate) const NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY: u32 = 3;

pub(crate) const NV_ENC_QP_MAP_DISABLED: u32 = 0x0;
pub(crate) const NV_ENC_MV_PRECISION_QUARTER_PEL: u32 = 0x03;

pub(crate) const NV_ENC_LEVEL_AUTOSELECT: u32 = 0;
pub(crate) const NV_ENC_LEVEL_AV1_AUTOSELECT: u32 = 24;
pub(crate) const NV_ENC_TIER_AV1_0: u32 = 0;
pub(crate) const NV_ENC_AV1_PART_SIZE_AUTOSELECT: u32 = 0;

pub(crate) const NV_ENC_PIC_STRUCT_FRAME: u32 = 0x01;

pub(crate) const NV_ENC_PIC_TYPE_P: u32 = 0x0;
pub(crate) const NV_ENC_PIC_TYPE_I: u32 = 0x02;
pub(crate) const NV_ENC_PIC_TYPE_IDR: u32 = 0x03;
pub(crate) const NV_ENC_PIC_TYPE_UNKNOWN: u32 = 0xFF;

pub(crate) const NV_ENC_PIC_FLAG_FORCEIDR: u32 = 0x2;
pub(crate) const NV_ENC_PIC_FLAG_OUTPUT_SPSPPS: u32 = 0x4;

pub(crate) const NV_ENC_BFRAME_REF_MODE_DISABLED: u32 = 0x0;
pub(crate) const NV_ENC_H264_ENTROPY_CODING_MODE_CAVLC: u32 = 0x2;
pub(crate) const NV_ENC_H264_BDIRECT_MODE_DISABLE: u32 = 0x1;
pub(crate) const NV_ENC_H264_FMO_DISABLE: u32 = 0x2;
pub(crate) const NV_ENC_H264_ADAPTIVE_TRANSFORM_DISABLE: u32 = 0x1;

// VUI / Color metadata enums
pub(crate) const NV_ENC_VUI_VIDEO_FORMAT_UNSPECIFIED: u32 = 5;
pub(crate) const NV_ENC_VUI_COLOR_PRIMARIES_BT709: u32 = 1;
pub(crate) const NV_ENC_VUI_TRANSFER_CHARACTERISTIC_BT709: u32 = 1;
pub(crate) const NV_ENC_VUI_MATRIX_COEFFS_BT709: u32 = 1;

// Capability query enums
pub(crate) const NV_ENC_CAPS_SUPPORTED_RATECONTROL_MODES: u32 = 1;
pub(crate) const NV_ENC_CAPS_WIDTH_MAX: u32 = 16;
pub(crate) const NV_ENC_CAPS_HEIGHT_MAX: u32 = 17;
pub(crate) const NV_ENC_CAPS_SUPPORT_DYN_BITRATE_CHANGE: u32 = 20;
pub(crate) const NV_ENC_CAPS_ASYNC_ENCODE_SUPPORT: u32 = 30;
pub(crate) const NV_ENC_CAPS_WIDTH_MIN: u32 = 45;
pub(crate) const NV_ENC_CAPS_HEIGHT_MIN: u32 = 46;

// Bitfield masks verified directly against gcc on nvEncodeAPI.h v12.1
pub(crate) const RC_FLAG_ENABLE_MIN_QP: u32 = 1 << 0;
pub(crate) const RC_FLAG_ENABLE_MAX_QP: u32 = 1 << 1;
pub(crate) const RC_FLAG_ENABLE_INITIAL_RC_QP: u32 = 1 << 2;
pub(crate) const RC_FLAG_ENABLE_AQ: u32 = 1 << 3;
pub(crate) const RC_FLAG_ENABLE_LOOKAHEAD: u32 = 1 << 5;
pub(crate) const RC_FLAG_ENABLE_TEMPORAL_AQ: u32 = 1 << 8;
pub(crate) const RC_FLAG_ZERO_REORDER_DELAY: u32 = 1 << 9;
pub(crate) const RC_FLAG_ENABLE_NON_REF_P: u32 = 1 << 10;
pub(crate) const RC_FLAG_STRICT_GOP_TARGET: u32 = 1 << 11;
pub(crate) const RC_FLAG_AQ_STRENGTH_SHIFT: u32 = 12;
pub(crate) const RC_FLAG_AQ_STRENGTH_MASK: u32 = 0xF << RC_FLAG_AQ_STRENGTH_SHIFT;
pub(crate) const RC_FLAG_ENABLE_EXT_LOOKAHEAD: u32 = 1 << 16;

pub(crate) const H264_FLAG_ENABLE_TEMPORAL_SVC: u32 = 1 << 0;
pub(crate) const H264_FLAG_HIERARCHICAL_P: u32 = 1 << 2;
pub(crate) const H264_FLAG_HIERARCHICAL_B: u32 = 1 << 3;
pub(crate) const H264_FLAG_OUTPUT_AUD: u32 = 1 << 6;
pub(crate) const H264_FLAG_DISABLE_SPSPPS: u32 = 1 << 7;
pub(crate) const H264_FLAG_ENABLE_CONSTRAINED_ENCODING: u32 = 1 << 11;
pub(crate) const H264_FLAG_REPEAT_SPSPPS: u32 = 1 << 12;
pub(crate) const H264_FLAG_ENABLE_FILLER_DATA: u32 = 1 << 17;

pub(crate) const AV1_FLAG_OUTPUT_ANNEX_B: u32 = 1 << 0;
pub(crate) const AV1_FLAG_ENABLE_TIMING_INFO: u32 = 1 << 1;
pub(crate) const AV1_FLAG_ENABLE_DECODER_MODEL_INFO: u32 = 1 << 2;
pub(crate) const AV1_FLAG_ENABLE_FRAME_ID_NUMBERS: u32 = 1 << 3;
pub(crate) const AV1_FLAG_DISABLE_SEQ_HDR: u32 = 1 << 4;
pub(crate) const AV1_FLAG_REPEAT_SEQ_HDR: u32 = 1 << 5;
pub(crate) const AV1_FLAG_ENABLE_INTRA_REFRESH: u32 = 1 << 6;
pub(crate) const AV1_FLAG_CHROMA_FORMAT_SHIFT: u32 = 7;
pub(crate) const AV1_FLAG_CHROMA_FORMAT_MASK: u32 = 0x3 << AV1_FLAG_CHROMA_FORMAT_SHIFT;
pub(crate) const AV1_FLAG_ENABLE_BITSTREAM_PADDING: u32 = 1 << 9;
pub(crate) const AV1_FLAG_ENABLE_CUSTOM_TILE_CONFIG: u32 = 1 << 10;
pub(crate) const AV1_FLAG_ENABLE_FILM_GRAIN_PARAMS: u32 = 1 << 11;
pub(crate) const AV1_FLAG_INPUT_BIT_DEPTH_SHIFT: u32 = 12;
pub(crate) const AV1_FLAG_INPUT_BIT_DEPTH_MASK: u32 = 0x7 << AV1_FLAG_INPUT_BIT_DEPTH_SHIFT;
pub(crate) const AV1_FLAG_PIXEL_BIT_DEPTH_SHIFT: u32 = 15;
pub(crate) const AV1_FLAG_PIXEL_BIT_DEPTH_MASK: u32 = 0x7 << AV1_FLAG_PIXEL_BIT_DEPTH_SHIFT;

pub(crate) const RECONF_FLAG_RESET_ENCODER: u32 = 1 << 0;
pub(crate) const RECONF_FLAG_FORCE_IDR: u32 = 1 << 1;

pub(crate) const LOCK_FLAG_DO_NOT_WAIT: u32 = 1 << 0;

#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct NV_ENC_CAPS_PARAM {
    pub version: u32,
    pub capsToQuery: u32,
    pub reserved: [u32; 62],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct NV_ENC_CREATE_BITSTREAM_BUFFER {
    pub version: u32,
    pub size: u32,
    pub memoryHeap: u32,
    pub reserved: u32,
    pub bitstreamBuffer: *mut c_void,
    pub bitstreamBufferPtr: *mut c_void,
    pub reserved1: [u32; 58],
    pub reserved2: [*mut c_void; 64],
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub(crate) struct NV_ENC_QP {
    pub qpInterP: u32,
    pub qpInterB: u32,
    pub qpIntra: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct NV_ENC_RC_PARAMS {
    pub version: u32,
    pub rateControlMode: u32,
    pub constQP: NV_ENC_QP,
    pub averageBitRate: u32,
    pub maxBitRate: u32,
    pub vbvBufferSize: u32,
    pub vbvInitialDelay: u32,
    pub bitfields: u32,
    pub minQP: NV_ENC_QP,
    pub maxQP: NV_ENC_QP,
    pub initialRCQP: NV_ENC_QP,
    pub temporallayerIdxMask: u32,
    pub temporalLayerQP: [u8; 8],
    pub targetQuality: u8,
    pub targetQualityLSB: u8,
    pub lookaheadDepth: u16,
    pub lowDelayKeyFrameScale: u8,
    pub yDcQPIndexOffset: i8,
    pub uDcQPIndexOffset: i8,
    pub vDcQPIndexOffset: i8,
    pub qpMapMode: u32,
    pub multiPass: u32,
    pub alphaLayerBitrateRatio: u32,
    pub cbQPIndexOffset: i8,
    pub crQPIndexOffset: i8,
    pub reserved2: u16,
    pub reserved: [u32; 4],
}

impl NV_ENC_RC_PARAMS {
    pub(crate) fn set_flag(&mut self, mask: u32, enabled: bool) {
        if enabled {
            self.bitfields |= mask;
        } else {
            self.bitfields &= !mask;
        }
    }

    pub(crate) fn set_aq_strength(&mut self, strength: u32) {
        self.bitfields = (self.bitfields & !RC_FLAG_AQ_STRENGTH_MASK)
            | ((strength & 0xF) << RC_FLAG_AQ_STRENGTH_SHIFT);
    }
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct NV_ENC_CONFIG_H264_VUI_PARAMETERS {
    pub overscanInfoPresentFlag: u32,
    pub overscanInfo: u32,
    pub videoSignalTypePresentFlag: u32,
    pub videoFormat: u32,
    pub videoFullRangeFlag: u32,
    pub colourDescriptionPresentFlag: u32,
    pub colourPrimaries: u32,
    pub transferCharacteristics: u32,
    pub colourMatrix: u32,
    pub chromaSampleLocationFlag: u32,
    pub chromaSampleLocationTop: u32,
    pub chromaSampleLocationBot: u32,
    pub bitstreamRestrictionFlag: u32,
    pub timingInfoPresentFlag: u32,
    pub numUnitInTicks: u32,
    pub timeScale: u32,
    pub reserved: [u32; 12],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct NVENC_EXTERNAL_ME_HINT_COUNTS_PER_BLOCKTYPE {
    pub bitfields: u32,
    pub reserved1: [u32; 3],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct NV_ENC_CONFIG_H264 {
    pub bitfields: u32,
    pub level: u32,
    pub idrPeriod: u32,
    pub separateColourPlaneFlag: u32,
    pub disableDeblockingFilterIDC: u32,
    pub numTemporalLayers: u32,
    pub spsId: u32,
    pub ppsId: u32,
    pub adaptiveTransformMode: u32,
    pub fmoMode: u32,
    pub bdirectMode: u32,
    pub entropyCodingMode: u32,
    pub stereoMode: u32,
    pub intraRefreshPeriod: u32,
    pub intraRefreshCnt: u32,
    pub maxNumRefFrames: u32,
    pub sliceMode: u32,
    pub sliceModeData: u32,
    pub h264VUIParameters: NV_ENC_CONFIG_H264_VUI_PARAMETERS,
    pub ltrNumFrames: u32,
    pub ltrTrustMode: u32,
    pub chromaFormatIDC: u32,
    pub maxTemporalLayers: u32,
    pub useBFramesAsRef: u32,
    pub numRefL0: u32,
    pub numRefL1: u32,
    pub reserved1: [u32; 267],
    pub reserved2: [*mut c_void; 64],
}

impl NV_ENC_CONFIG_H264 {
    pub(crate) fn set_flag(&mut self, mask: u32, enabled: bool) {
        if enabled {
            self.bitfields |= mask;
        } else {
            self.bitfields &= !mask;
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct NV_ENC_CONFIG_AV1 {
    pub level: u32,
    pub tier: u32,
    pub minPartSize: u32,
    pub maxPartSize: u32,
    pub bitfields: u32,
    pub idrPeriod: u32,
    pub intraRefreshPeriod: u32,
    pub intraRefreshCnt: u32,
    pub maxNumRefFramesInDPB: u32,
    pub numTileColumns: u32,
    pub numTileRows: u32,
    pub tileWidths: *mut u32,
    pub tileHeights: *mut u32,
    pub maxTemporalLayersMinus1: u32,
    pub colorPrimaries: u32,
    pub transferCharacteristics: u32,
    pub matrixCoefficients: u32,
    pub colorRange: u32,
    pub chromaSamplePosition: u32,
    pub useBFramesAsRef: u32,
    pub filmGrainParams: *mut c_void,
    pub numFwdRefs: u32,
    pub numBwdRefs: u32,
    pub reserved1: [u32; 235],
    pub reserved2: [*mut c_void; 62],
}

impl NV_ENC_CONFIG_AV1 {
    pub(crate) fn set_flag(&mut self, mask: u32, enabled: bool) {
        if enabled {
            self.bitfields |= mask;
        } else {
            self.bitfields &= !mask;
        }
    }

    pub(crate) fn set_chroma_format_idc(&mut self, value: u32) {
        self.bitfields = (self.bitfields & !AV1_FLAG_CHROMA_FORMAT_MASK)
            | ((value & 0x3) << AV1_FLAG_CHROMA_FORMAT_SHIFT);
    }

    pub(crate) fn set_input_bit_depth_minus8(&mut self, value: u32) {
        self.bitfields = (self.bitfields & !AV1_FLAG_INPUT_BIT_DEPTH_MASK)
            | ((value & 0x7) << AV1_FLAG_INPUT_BIT_DEPTH_SHIFT);
    }

    pub(crate) fn set_pixel_bit_depth_minus8(&mut self, value: u32) {
        self.bitfields = (self.bitfields & !AV1_FLAG_PIXEL_BIT_DEPTH_MASK)
            | ((value & 0x7) << AV1_FLAG_PIXEL_BIT_DEPTH_SHIFT);
    }
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) union NV_ENC_CODEC_CONFIG {
    pub h264Config: NV_ENC_CONFIG_H264,
    pub av1Config: NV_ENC_CONFIG_AV1,
    pub reserved: [u32; 320],
}

impl NV_ENC_CODEC_CONFIG {
    pub(crate) fn h264_mut(&mut self) -> &mut NV_ENC_CONFIG_H264 {
        // SAFETY: `NV_ENC_CONFIG_H264` consists strictly of POD integers and raw pointers where
        // every bit pattern is valid; callers select the variant matching the configured codec.
        unsafe { &mut self.h264Config }
    }

    pub(crate) fn av1_mut(&mut self) -> &mut NV_ENC_CONFIG_AV1 {
        // SAFETY: `NV_ENC_CONFIG_AV1` consists strictly of POD integers and raw pointers where
        // every bit pattern is valid; callers select the variant matching the configured codec.
        unsafe { &mut self.av1Config }
    }

    pub(crate) fn h264(&self) -> &NV_ENC_CONFIG_H264 {
        // SAFETY: `NV_ENC_CONFIG_H264` consists strictly of POD integers and raw pointers where
        // every bit pattern is valid.
        unsafe { &self.h264Config }
    }

    pub(crate) fn av1(&self) -> &NV_ENC_CONFIG_AV1 {
        // SAFETY: `NV_ENC_CONFIG_AV1` consists strictly of POD integers and raw pointers where
        // every bit pattern is valid.
        unsafe { &self.av1Config }
    }
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct NV_ENC_CONFIG {
    pub version: u32,
    pub profileGUID: Guid,
    pub gopLength: u32,
    pub frameIntervalP: i32,
    pub monoChromeEncoding: u32,
    pub frameFieldMode: u32,
    pub mvPrecision: u32,
    pub rcParams: NV_ENC_RC_PARAMS,
    pub encodeCodecConfig: NV_ENC_CODEC_CONFIG,
    pub reserved: [u32; 278],
    pub reserved2: [*mut c_void; 64],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct NV_ENC_INITIALIZE_PARAMS {
    pub version: u32,
    pub encodeGUID: Guid,
    pub presetGUID: Guid,
    pub encodeWidth: u32,
    pub encodeHeight: u32,
    pub darWidth: u32,
    pub darHeight: u32,
    pub frameRateNum: u32,
    pub frameRateDen: u32,
    pub enableEncodeAsync: u32,
    pub enablePTD: u32,
    pub bitfields: u32,
    pub privDataSize: u32,
    pub privData: *mut c_void,
    pub encodeConfig: *mut NV_ENC_CONFIG,
    pub maxEncodeWidth: u32,
    pub maxEncodeHeight: u32,
    pub maxMEHintCountsPerBlock: [NVENC_EXTERNAL_ME_HINT_COUNTS_PER_BLOCKTYPE; 2],
    pub tuningInfo: u32,
    pub bufferFormat: u32,
    pub numStateBuffers: u32,
    pub outputStatsLevel: u32,
    pub reserved: [u32; 285],
    pub reserved2: [*mut c_void; 64],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct NV_ENC_RECONFIGURE_PARAMS {
    pub version: u32,
    pub reInitEncodeParams: NV_ENC_INITIALIZE_PARAMS,
    pub bitfields: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct NV_ENC_PRESET_CONFIG {
    pub version: u32,
    pub presetCfg: NV_ENC_CONFIG,
    pub reserved1: [u32; 255],
    pub reserved2: [*mut c_void; 64],
}

/// Exact-size (`1552` bytes, align `8`) opaque storage for `NV_ENC_CODEC_PIC_PARAMS`.
#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct NV_ENC_CODEC_PIC_PARAMS {
    pub raw: [u64; 194],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct NV_ENC_PIC_PARAMS {
    pub version: u32,
    pub inputWidth: u32,
    pub inputHeight: u32,
    pub inputPitch: u32,
    pub encodePicFlags: u32,
    pub frameIdx: u32,
    pub inputTimeStamp: u64,
    pub inputDuration: u64,
    pub inputBuffer: *mut c_void,
    pub outputBitstream: *mut c_void,
    pub completionEvent: *mut c_void,
    pub bufferFmt: u32,
    pub pictureStruct: u32,
    pub pictureType: u32,
    pub codecPicParams: NV_ENC_CODEC_PIC_PARAMS,
    pub meHintCountsPerBlock: [NVENC_EXTERNAL_ME_HINT_COUNTS_PER_BLOCKTYPE; 2],
    pub meExternalHints: *mut c_void,
    pub reserved1: [u32; 6],
    pub reserved2: [*mut c_void; 2],
    pub qpDeltaMap: *mut i8,
    pub qpDeltaMapSize: u32,
    pub reservedBitFields: u32,
    pub meHintRefPicDist: [u16; 2],
    pub alphaBuffer: *mut c_void,
    pub meExternalSbHints: *mut c_void,
    pub meSbHintsCount: u32,
    pub stateBufferIdx: u32,
    pub outputReconBuffer: *mut c_void,
    pub reserved3: [u32; 284],
    pub reserved4: [*mut c_void; 57],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct NV_ENC_LOCK_BITSTREAM {
    pub version: u32,
    pub bitfields: u32,
    pub outputBitstream: *mut c_void,
    pub sliceOffsets: *mut u32,
    pub frameIdx: u32,
    pub hwEncodeStatus: u32,
    pub numSlices: u32,
    pub bitstreamSizeInBytes: u32,
    pub outputTimeStamp: u64,
    pub outputDuration: u64,
    pub bitstreamBufferPtr: *mut c_void,
    pub pictureType: u32,
    pub pictureStruct: u32,
    pub frameAvgQP: u32,
    pub frameSatd: u32,
    pub ltrFrameIdx: u32,
    pub ltrFrameBitmap: u32,
    pub temporalId: u32,
    pub intraMBCount: u32,
    pub interMBCount: u32,
    pub averageMVX: i32,
    pub averageMVY: i32,
    pub alphaLayerSizeInBytes: u32,
    pub outputStatsPtrSize: u32,
    pub outputStatsPtr: *mut c_void,
    pub frameIdxDisplay: u32,
    pub reserved1: [u32; 220],
    pub reserved2: [*mut c_void; 63],
    pub reservedInternal: [u32; 8],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct NV_ENC_MAP_INPUT_RESOURCE {
    pub version: u32,
    pub subResourceIndex: u32,
    pub inputResource: *mut c_void,
    pub registeredResource: *mut c_void,
    pub mappedResource: *mut c_void,
    pub mappedBufferFmt: u32,
    pub reserved1: [u32; 251],
    pub reserved2: [*mut c_void; 63],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct NV_ENC_REGISTER_RESOURCE {
    pub version: u32,
    pub resourceType: u32,
    pub width: u32,
    pub height: u32,
    pub pitch: u32,
    pub subResourceIndex: u32,
    pub resourceToRegister: *mut c_void,
    pub registeredResource: *mut c_void,
    pub bufferFormat: u32,
    pub bufferUsage: u32,
    pub pInputFencePoint: *mut c_void,
    pub chromaOffset: [u32; 2],
    pub reserved1: [u32; 245],
    pub reserved2: [*mut c_void; 61],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct NV_ENC_EVENT_PARAMS {
    pub version: u32,
    pub reserved: u32,
    pub completionEvent: *mut c_void,
    pub reserved1: [u32; 253],
    pub reserved2: [*mut c_void; 64],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS {
    pub version: u32,
    pub deviceType: u32,
    pub device: *mut c_void,
    pub reserved: *mut c_void,
    pub apiVersion: u32,
    pub reserved1: [u32; 253],
    pub reserved2: [*mut c_void; 64],
}

// Entry-point and function-table signatures
pub(crate) type PFN_NvEncodeAPIGetMaxSupportedVersion =
    unsafe extern "system" fn(*mut u32) -> NVENCSTATUS;
pub(crate) type PFN_NvEncodeAPICreateInstance =
    unsafe extern "system" fn(*mut NV_ENCODE_API_FUNCTION_LIST) -> NVENCSTATUS;

pub(crate) type PFN_nvEncOpenEncodeSession =
    unsafe extern "system" fn(*mut c_void, u32, *mut *mut c_void) -> NVENCSTATUS;
pub(crate) type PFN_nvEncGetEncodeGUIDCount =
    unsafe extern "system" fn(*mut c_void, *mut u32) -> NVENCSTATUS;
pub(crate) type PFN_nvEncGetEncodeProfileGUIDCount =
    unsafe extern "system" fn(*mut c_void, Guid, *mut u32) -> NVENCSTATUS;
pub(crate) type PFN_nvEncGetEncodeProfileGUIDs =
    unsafe extern "system" fn(*mut c_void, Guid, *mut Guid, u32, *mut u32) -> NVENCSTATUS;
pub(crate) type PFN_nvEncGetEncodeGUIDs =
    unsafe extern "system" fn(*mut c_void, *mut Guid, u32, *mut u32) -> NVENCSTATUS;
pub(crate) type PFN_nvEncGetInputFormatCount =
    unsafe extern "system" fn(*mut c_void, Guid, *mut u32) -> NVENCSTATUS;
pub(crate) type PFN_nvEncGetInputFormats =
    unsafe extern "system" fn(*mut c_void, Guid, *mut u32, u32, *mut u32) -> NVENCSTATUS;
pub(crate) type PFN_nvEncGetEncodeCaps =
    unsafe extern "system" fn(*mut c_void, Guid, *mut NV_ENC_CAPS_PARAM, *mut c_int) -> NVENCSTATUS;
pub(crate) type PFN_nvEncGetEncodePresetCount =
    unsafe extern "system" fn(*mut c_void, Guid, *mut u32) -> NVENCSTATUS;
pub(crate) type PFN_nvEncGetEncodePresetGUIDs =
    unsafe extern "system" fn(*mut c_void, Guid, *mut Guid, u32, *mut u32) -> NVENCSTATUS;
pub(crate) type PFN_nvEncGetEncodePresetConfig =
    unsafe extern "system" fn(*mut c_void, Guid, Guid, *mut NV_ENC_PRESET_CONFIG) -> NVENCSTATUS;
pub(crate) type PFN_nvEncGetEncodePresetConfigEx = unsafe extern "system" fn(
    *mut c_void,
    Guid,
    Guid,
    u32,
    *mut NV_ENC_PRESET_CONFIG,
) -> NVENCSTATUS;
pub(crate) type PFN_nvEncInitializeEncoder =
    unsafe extern "system" fn(*mut c_void, *mut NV_ENC_INITIALIZE_PARAMS) -> NVENCSTATUS;
pub(crate) type PFN_nvEncCreateBitstreamBuffer =
    unsafe extern "system" fn(*mut c_void, *mut NV_ENC_CREATE_BITSTREAM_BUFFER) -> NVENCSTATUS;
pub(crate) type PFN_nvEncDestroyBitstreamBuffer =
    unsafe extern "system" fn(*mut c_void, *mut c_void) -> NVENCSTATUS;
pub(crate) type PFN_nvEncEncodePicture =
    unsafe extern "system" fn(*mut c_void, *mut NV_ENC_PIC_PARAMS) -> NVENCSTATUS;
pub(crate) type PFN_nvEncLockBitstream =
    unsafe extern "system" fn(*mut c_void, *mut NV_ENC_LOCK_BITSTREAM) -> NVENCSTATUS;
pub(crate) type PFN_nvEncUnlockBitstream =
    unsafe extern "system" fn(*mut c_void, *mut c_void) -> NVENCSTATUS;
pub(crate) type PFN_nvEncRegisterAsyncEvent =
    unsafe extern "system" fn(*mut c_void, *mut NV_ENC_EVENT_PARAMS) -> NVENCSTATUS;
pub(crate) type PFN_nvEncUnregisterAsyncEvent =
    unsafe extern "system" fn(*mut c_void, *mut NV_ENC_EVENT_PARAMS) -> NVENCSTATUS;
pub(crate) type PFN_nvEncMapInputResource =
    unsafe extern "system" fn(*mut c_void, *mut NV_ENC_MAP_INPUT_RESOURCE) -> NVENCSTATUS;
pub(crate) type PFN_nvEncUnmapInputResource =
    unsafe extern "system" fn(*mut c_void, *mut c_void) -> NVENCSTATUS;
pub(crate) type PFN_nvEncDestroyEncoder = unsafe extern "system" fn(*mut c_void) -> NVENCSTATUS;
pub(crate) type PFN_nvEncOpenEncodeSessionEx = unsafe extern "system" fn(
    *mut NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS,
    *mut *mut c_void,
) -> NVENCSTATUS;
pub(crate) type PFN_nvEncRegisterResource =
    unsafe extern "system" fn(*mut c_void, *mut NV_ENC_REGISTER_RESOURCE) -> NVENCSTATUS;
pub(crate) type PFN_nvEncUnregisterResource =
    unsafe extern "system" fn(*mut c_void, *mut c_void) -> NVENCSTATUS;
pub(crate) type PFN_nvEncReconfigureEncoder =
    unsafe extern "system" fn(*mut c_void, *mut NV_ENC_RECONFIGURE_PARAMS) -> NVENCSTATUS;
pub(crate) type PFN_nvEncGetLastErrorString =
    unsafe extern "system" fn(*mut c_void) -> *const c_char;
pub(crate) type PFN_nvEncSetIOCudaStreams =
    unsafe extern "system" fn(*mut c_void, *mut c_void, *mut c_void) -> NVENCSTATUS;

#[repr(C)]
pub(crate) struct NV_ENCODE_API_FUNCTION_LIST {
    pub version: u32,
    pub reserved: u32,
    pub nvEncOpenEncodeSession: Option<PFN_nvEncOpenEncodeSession>,
    pub nvEncGetEncodeGUIDCount: Option<PFN_nvEncGetEncodeGUIDCount>,
    pub nvEncGetEncodeProfileGUIDCount: Option<PFN_nvEncGetEncodeProfileGUIDCount>,
    pub nvEncGetEncodeProfileGUIDs: Option<PFN_nvEncGetEncodeProfileGUIDs>,
    pub nvEncGetEncodeGUIDs: Option<PFN_nvEncGetEncodeGUIDs>,
    pub nvEncGetInputFormatCount: Option<PFN_nvEncGetInputFormatCount>,
    pub nvEncGetInputFormats: Option<PFN_nvEncGetInputFormats>,
    pub nvEncGetEncodeCaps: Option<PFN_nvEncGetEncodeCaps>,
    pub nvEncGetEncodePresetCount: Option<PFN_nvEncGetEncodePresetCount>,
    pub nvEncGetEncodePresetGUIDs: Option<PFN_nvEncGetEncodePresetGUIDs>,
    pub nvEncGetEncodePresetConfig: Option<PFN_nvEncGetEncodePresetConfig>,
    pub nvEncInitializeEncoder: Option<PFN_nvEncInitializeEncoder>,
    pub nvEncCreateInputBuffer: *mut c_void,
    pub nvEncDestroyInputBuffer: *mut c_void,
    pub nvEncCreateBitstreamBuffer: Option<PFN_nvEncCreateBitstreamBuffer>,
    pub nvEncDestroyBitstreamBuffer: Option<PFN_nvEncDestroyBitstreamBuffer>,
    pub nvEncEncodePicture: Option<PFN_nvEncEncodePicture>,
    pub nvEncLockBitstream: Option<PFN_nvEncLockBitstream>,
    pub nvEncUnlockBitstream: Option<PFN_nvEncUnlockBitstream>,
    pub nvEncLockInputBuffer: *mut c_void,
    pub nvEncUnlockInputBuffer: *mut c_void,
    pub nvEncGetEncodeStats: *mut c_void,
    pub nvEncGetSequenceParams: *mut c_void,
    pub nvEncRegisterAsyncEvent: Option<PFN_nvEncRegisterAsyncEvent>,
    pub nvEncUnregisterAsyncEvent: Option<PFN_nvEncUnregisterAsyncEvent>,
    pub nvEncMapInputResource: Option<PFN_nvEncMapInputResource>,
    pub nvEncUnmapInputResource: Option<PFN_nvEncUnmapInputResource>,
    pub nvEncDestroyEncoder: Option<PFN_nvEncDestroyEncoder>,
    pub nvEncInvalidateRefFrames: *mut c_void,
    pub nvEncOpenEncodeSessionEx: Option<PFN_nvEncOpenEncodeSessionEx>,
    pub nvEncRegisterResource: Option<PFN_nvEncRegisterResource>,
    pub nvEncUnregisterResource: Option<PFN_nvEncUnregisterResource>,
    pub nvEncReconfigureEncoder: Option<PFN_nvEncReconfigureEncoder>,
    pub reserved1: *mut c_void,
    pub nvEncCreateMVBuffer: *mut c_void,
    pub nvEncDestroyMVBuffer: *mut c_void,
    pub nvEncRunMotionEstimationOnly: *mut c_void,
    pub nvEncGetLastErrorString: Option<PFN_nvEncGetLastErrorString>,
    pub nvEncSetIOCudaStreams: Option<PFN_nvEncSetIOCudaStreams>,
    pub nvEncGetEncodePresetConfigEx: Option<PFN_nvEncGetEncodePresetConfigEx>,
    pub nvEncGetSequenceParamEx: *mut c_void,
    pub nvEncRestoreEncoderState: *mut c_void,
    pub nvEncLookaheadPicture: *mut c_void,
    pub reserved2: [*mut c_void; 275],
}

// SAFETY: Every type below is a `#[repr(C)]` C POD structure whose fields are integers, raw
// pointers, arrays thereof, or `Option<extern "system" fn>`, all valid when zero-initialized.
unsafe impl Zeroable for NV_ENC_CAPS_PARAM {}
// SAFETY: POD C struct valid when zero-initialized.
unsafe impl Zeroable for NV_ENC_CREATE_BITSTREAM_BUFFER {}
// SAFETY: POD C struct valid when zero-initialized.
unsafe impl Zeroable for NV_ENC_RC_PARAMS {}
// SAFETY: POD C struct valid when zero-initialized.
unsafe impl Zeroable for NV_ENC_CONFIG {}
// SAFETY: POD C struct valid when zero-initialized.
unsafe impl Zeroable for NV_ENC_INITIALIZE_PARAMS {}
// SAFETY: POD C struct valid when zero-initialized.
unsafe impl Zeroable for NV_ENC_RECONFIGURE_PARAMS {}
// SAFETY: POD C struct valid when zero-initialized.
unsafe impl Zeroable for NV_ENC_PRESET_CONFIG {}
// SAFETY: POD C struct valid when zero-initialized.
unsafe impl Zeroable for NV_ENC_PIC_PARAMS {}
// SAFETY: POD C struct valid when zero-initialized.
unsafe impl Zeroable for NV_ENC_LOCK_BITSTREAM {}
// SAFETY: POD C struct valid when zero-initialized.
unsafe impl Zeroable for NV_ENC_MAP_INPUT_RESOURCE {}
// SAFETY: POD C struct valid when zero-initialized.
unsafe impl Zeroable for NV_ENC_REGISTER_RESOURCE {}
// SAFETY: POD C struct valid when zero-initialized.
unsafe impl Zeroable for NV_ENC_EVENT_PARAMS {}
// SAFETY: POD C struct valid when zero-initialized.
unsafe impl Zeroable for NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS {}
// SAFETY: POD C struct valid when zero-initialized.
unsafe impl Zeroable for NV_ENCODE_API_FUNCTION_LIST {}

// Compile-time ABI layout verification against `gcc` output on pinned `nvEncodeAPI.h` v12.1 (64-bit).
#[cfg(target_pointer_width = "64")]
const _: () = {
    assert!(NVENCAPI_VERSION == 0x0100_000C);
    assert!(NV_ENCODE_API_FUNCTION_LIST_VER == 0x7102_000C);
    assert!(NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER == 0x7101_000C);
    assert!(NV_ENC_CAPS_PARAM_VER == 0x7101_000C);
    assert!(NV_ENC_PRESET_CONFIG_VER == 0xF104_000C);
    assert!(NV_ENC_CONFIG_VER == 0xF108_000C);
    assert!(NV_ENC_RC_PARAMS_VER == 0x7101_000C);
    assert!(NV_ENC_INITIALIZE_PARAMS_VER == 0xF106_000C);
    assert!(NV_ENC_RECONFIGURE_PARAMS_VER == 0xF101_000C);
    assert!(NV_ENC_CREATE_BITSTREAM_BUFFER_VER == 0x7101_000C);
    assert!(NV_ENC_REGISTER_RESOURCE_VER == 0x7104_000C);
    assert!(NV_ENC_MAP_INPUT_RESOURCE_VER == 0x7104_000C);
    assert!(NV_ENC_PIC_PARAMS_VER == 0xF106_000C);
    assert!(NV_ENC_LOCK_BITSTREAM_VER == 0xF101_000C);
    assert!(NV_ENC_EVENT_PARAMS_VER == 0x7101_000C);

    assert!(size_of::<Guid>() == 16 && align_of::<Guid>() == 4);
    assert!(size_of::<NV_ENC_CAPS_PARAM>() == 256);
    assert!(offset_of!(NV_ENC_CAPS_PARAM, capsToQuery) == 4);

    assert!(size_of::<NV_ENC_CREATE_BITSTREAM_BUFFER>() == 776);
    assert!(offset_of!(NV_ENC_CREATE_BITSTREAM_BUFFER, bitstreamBuffer) == 16);
    assert!(offset_of!(NV_ENC_CREATE_BITSTREAM_BUFFER, reserved1) == 32);
    assert!(offset_of!(NV_ENC_CREATE_BITSTREAM_BUFFER, reserved2) == 264);

    assert!(size_of::<NV_ENC_QP>() == 12);
    assert!(size_of::<NV_ENC_RC_PARAMS>() == 128);
    assert!(offset_of!(NV_ENC_RC_PARAMS, averageBitRate) == 20);
    assert!(offset_of!(NV_ENC_RC_PARAMS, vbvBufferSize) == 28);
    assert!(offset_of!(NV_ENC_RC_PARAMS, vbvInitialDelay) == 32);
    assert!(offset_of!(NV_ENC_RC_PARAMS, bitfields) == 36);
    assert!(offset_of!(NV_ENC_RC_PARAMS, minQP) == 40);
    assert!(offset_of!(NV_ENC_RC_PARAMS, lookaheadDepth) == 90);
    assert!(offset_of!(NV_ENC_RC_PARAMS, qpMapMode) == 96);
    assert!(offset_of!(NV_ENC_RC_PARAMS, multiPass) == 100);
    assert!(offset_of!(NV_ENC_RC_PARAMS, reserved) == 112);

    assert!(size_of::<NV_ENC_CONFIG_H264_VUI_PARAMETERS>() == 112);
    assert!(
        offset_of!(
            NV_ENC_CONFIG_H264_VUI_PARAMETERS,
            videoSignalTypePresentFlag
        ) == 8
    );
    assert!(offset_of!(NV_ENC_CONFIG_H264_VUI_PARAMETERS, colourMatrix) == 32);
    assert!(offset_of!(NV_ENC_CONFIG_H264_VUI_PARAMETERS, timingInfoPresentFlag) == 52);
    assert!(offset_of!(NV_ENC_CONFIG_H264_VUI_PARAMETERS, timeScale) == 60);

    assert!(size_of::<NV_ENC_CONFIG_H264>() == 1792);
    assert!(offset_of!(NV_ENC_CONFIG_H264, idrPeriod) == 8);
    assert!(offset_of!(NV_ENC_CONFIG_H264, entropyCodingMode) == 44);
    assert!(offset_of!(NV_ENC_CONFIG_H264, sliceMode) == 64);
    assert!(offset_of!(NV_ENC_CONFIG_H264, h264VUIParameters) == 72);
    assert!(offset_of!(NV_ENC_CONFIG_H264, chromaFormatIDC) == 192);
    assert!(offset_of!(NV_ENC_CONFIG_H264, reserved1) == 212);
    assert!(offset_of!(NV_ENC_CONFIG_H264, reserved2) == 1280);

    assert!(size_of::<NV_ENC_CONFIG_AV1>() == 1552);
    assert!(offset_of!(NV_ENC_CONFIG_AV1, bitfields) == 16);
    assert!(offset_of!(NV_ENC_CONFIG_AV1, idrPeriod) == 20);
    assert!(offset_of!(NV_ENC_CONFIG_AV1, tileWidths) == 48);
    assert!(offset_of!(NV_ENC_CONFIG_AV1, maxTemporalLayersMinus1) == 64);
    assert!(offset_of!(NV_ENC_CONFIG_AV1, colorPrimaries) == 68);
    assert!(offset_of!(NV_ENC_CONFIG_AV1, colorRange) == 80);
    assert!(offset_of!(NV_ENC_CONFIG_AV1, filmGrainParams) == 96);
    assert!(offset_of!(NV_ENC_CONFIG_AV1, reserved1) == 112);
    assert!(offset_of!(NV_ENC_CONFIG_AV1, reserved2) == 1056);

    assert!(size_of::<NV_ENC_CODEC_CONFIG>() == 1792);
    assert!(size_of::<NV_ENC_CONFIG>() == 3584);
    assert!(offset_of!(NV_ENC_CONFIG, profileGUID) == 4);
    assert!(offset_of!(NV_ENC_CONFIG, gopLength) == 20);
    assert!(offset_of!(NV_ENC_CONFIG, frameIntervalP) == 24);
    assert!(offset_of!(NV_ENC_CONFIG, rcParams) == 40);
    assert!(offset_of!(NV_ENC_CONFIG, encodeCodecConfig) == 168);
    assert!(offset_of!(NV_ENC_CONFIG, reserved) == 1960);
    assert!(offset_of!(NV_ENC_CONFIG, reserved2) == 3072);

    assert!(size_of::<NV_ENC_INITIALIZE_PARAMS>() == 1808);
    assert!(offset_of!(NV_ENC_INITIALIZE_PARAMS, encodeGUID) == 4);
    assert!(offset_of!(NV_ENC_INITIALIZE_PARAMS, presetGUID) == 20);
    assert!(offset_of!(NV_ENC_INITIALIZE_PARAMS, encodeWidth) == 36);
    assert!(offset_of!(NV_ENC_INITIALIZE_PARAMS, frameRateNum) == 52);
    assert!(offset_of!(NV_ENC_INITIALIZE_PARAMS, enableEncodeAsync) == 60);
    assert!(offset_of!(NV_ENC_INITIALIZE_PARAMS, enablePTD) == 64);
    assert!(offset_of!(NV_ENC_INITIALIZE_PARAMS, bitfields) == 68);
    assert!(offset_of!(NV_ENC_INITIALIZE_PARAMS, encodeConfig) == 88);
    assert!(offset_of!(NV_ENC_INITIALIZE_PARAMS, tuningInfo) == 136);
    assert!(offset_of!(NV_ENC_INITIALIZE_PARAMS, reserved) == 152);
    assert!(offset_of!(NV_ENC_INITIALIZE_PARAMS, reserved2) == 1296);

    assert!(size_of::<NV_ENC_RECONFIGURE_PARAMS>() == 1824);
    assert!(offset_of!(NV_ENC_RECONFIGURE_PARAMS, reInitEncodeParams) == 8);
    assert!(offset_of!(NV_ENC_RECONFIGURE_PARAMS, bitfields) == 1816);

    assert!(size_of::<NV_ENC_PRESET_CONFIG>() == 5128);
    assert!(offset_of!(NV_ENC_PRESET_CONFIG, presetCfg) == 8);
    assert!(offset_of!(NV_ENC_PRESET_CONFIG, reserved1) == 3592);
    assert!(offset_of!(NV_ENC_PRESET_CONFIG, reserved2) == 4616);

    assert!(size_of::<NV_ENC_CODEC_PIC_PARAMS>() == 1552);
    assert!(size_of::<NV_ENC_PIC_PARAMS>() == 3360);
    assert!(offset_of!(NV_ENC_PIC_PARAMS, encodePicFlags) == 16);
    assert!(offset_of!(NV_ENC_PIC_PARAMS, inputTimeStamp) == 24);
    assert!(offset_of!(NV_ENC_PIC_PARAMS, inputBuffer) == 40);
    assert!(offset_of!(NV_ENC_PIC_PARAMS, outputBitstream) == 48);
    assert!(offset_of!(NV_ENC_PIC_PARAMS, completionEvent) == 56);
    assert!(offset_of!(NV_ENC_PIC_PARAMS, bufferFmt) == 64);
    assert!(offset_of!(NV_ENC_PIC_PARAMS, codecPicParams) == 80);
    assert!(offset_of!(NV_ENC_PIC_PARAMS, meHintCountsPerBlock) == 1632);
    assert!(offset_of!(NV_ENC_PIC_PARAMS, qpDeltaMap) == 1712);
    assert!(offset_of!(NV_ENC_PIC_PARAMS, outputReconBuffer) == 1760);
    assert!(offset_of!(NV_ENC_PIC_PARAMS, reserved3) == 1768);
    assert!(offset_of!(NV_ENC_PIC_PARAMS, reserved4) == 2904);

    assert!(size_of::<NV_ENC_LOCK_BITSTREAM>() == 1552);
    assert!(offset_of!(NV_ENC_LOCK_BITSTREAM, bitfields) == 4);
    assert!(offset_of!(NV_ENC_LOCK_BITSTREAM, outputBitstream) == 8);
    assert!(offset_of!(NV_ENC_LOCK_BITSTREAM, bitstreamSizeInBytes) == 36);
    assert!(offset_of!(NV_ENC_LOCK_BITSTREAM, outputTimeStamp) == 40);
    assert!(offset_of!(NV_ENC_LOCK_BITSTREAM, bitstreamBufferPtr) == 56);
    assert!(offset_of!(NV_ENC_LOCK_BITSTREAM, pictureType) == 64);
    assert!(offset_of!(NV_ENC_LOCK_BITSTREAM, reserved1) == 132);
    assert!(offset_of!(NV_ENC_LOCK_BITSTREAM, reserved2) == 1016);
    assert!(offset_of!(NV_ENC_LOCK_BITSTREAM, reservedInternal) == 1520);

    assert!(size_of::<NV_ENC_MAP_INPUT_RESOURCE>() == 1544);
    assert!(offset_of!(NV_ENC_MAP_INPUT_RESOURCE, registeredResource) == 16);
    assert!(offset_of!(NV_ENC_MAP_INPUT_RESOURCE, mappedResource) == 24);
    assert!(offset_of!(NV_ENC_MAP_INPUT_RESOURCE, mappedBufferFmt) == 32);

    assert!(size_of::<NV_ENC_REGISTER_RESOURCE>() == 1536);
    assert!(offset_of!(NV_ENC_REGISTER_RESOURCE, pitch) == 16);
    assert!(offset_of!(NV_ENC_REGISTER_RESOURCE, resourceToRegister) == 24);
    assert!(offset_of!(NV_ENC_REGISTER_RESOURCE, registeredResource) == 32);
    assert!(offset_of!(NV_ENC_REGISTER_RESOURCE, bufferFormat) == 40);
    assert!(offset_of!(NV_ENC_REGISTER_RESOURCE, bufferUsage) == 44);
    assert!(offset_of!(NV_ENC_REGISTER_RESOURCE, reserved1) == 64);
    assert!(offset_of!(NV_ENC_REGISTER_RESOURCE, reserved2) == 1048);

    assert!(size_of::<NV_ENC_EVENT_PARAMS>() == 1544);
    assert!(offset_of!(NV_ENC_EVENT_PARAMS, completionEvent) == 8);

    assert!(size_of::<NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS>() == 1552);
    assert!(offset_of!(NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS, deviceType) == 4);
    assert!(offset_of!(NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS, device) == 8);
    assert!(offset_of!(NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS, apiVersion) == 24);
    assert!(offset_of!(NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS, reserved1) == 28);
    assert!(offset_of!(NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS, reserved2) == 1040);

    assert!(size_of::<NV_ENCODE_API_FUNCTION_LIST>() == 2552);
    assert!(offset_of!(NV_ENCODE_API_FUNCTION_LIST, nvEncOpenEncodeSession) == 8);
    assert!(offset_of!(NV_ENCODE_API_FUNCTION_LIST, nvEncGetEncodeGUIDCount) == 16);
    assert!(offset_of!(NV_ENCODE_API_FUNCTION_LIST, nvEncGetEncodeProfileGUIDCount) == 24);
    assert!(offset_of!(NV_ENCODE_API_FUNCTION_LIST, nvEncGetEncodeProfileGUIDs) == 32);
    assert!(offset_of!(NV_ENCODE_API_FUNCTION_LIST, nvEncGetEncodeGUIDs) == 40);
    assert!(offset_of!(NV_ENCODE_API_FUNCTION_LIST, nvEncGetEncodeCaps) == 64);
    assert!(offset_of!(NV_ENCODE_API_FUNCTION_LIST, nvEncInitializeEncoder) == 96);
    assert!(offset_of!(NV_ENCODE_API_FUNCTION_LIST, nvEncCreateBitstreamBuffer) == 120);
    assert!(offset_of!(NV_ENCODE_API_FUNCTION_LIST, nvEncEncodePicture) == 136);
    assert!(offset_of!(NV_ENCODE_API_FUNCTION_LIST, nvEncLockBitstream) == 144);
    assert!(offset_of!(NV_ENCODE_API_FUNCTION_LIST, nvEncRegisterAsyncEvent) == 192);
    assert!(offset_of!(NV_ENCODE_API_FUNCTION_LIST, nvEncMapInputResource) == 208);
    assert!(offset_of!(NV_ENCODE_API_FUNCTION_LIST, nvEncDestroyEncoder) == 224);
    assert!(offset_of!(NV_ENCODE_API_FUNCTION_LIST, nvEncOpenEncodeSessionEx) == 240);
    assert!(offset_of!(NV_ENCODE_API_FUNCTION_LIST, nvEncRegisterResource) == 248);
    assert!(offset_of!(NV_ENCODE_API_FUNCTION_LIST, nvEncReconfigureEncoder) == 264);
    assert!(offset_of!(NV_ENCODE_API_FUNCTION_LIST, nvEncGetLastErrorString) == 304);
    assert!(offset_of!(NV_ENCODE_API_FUNCTION_LIST, nvEncSetIOCudaStreams) == 312);
    assert!(offset_of!(NV_ENCODE_API_FUNCTION_LIST, nvEncGetEncodePresetConfigEx) == 320);
    assert!(offset_of!(NV_ENCODE_API_FUNCTION_LIST, nvEncLookaheadPicture) == 344);
    assert!(offset_of!(NV_ENCODE_API_FUNCTION_LIST, reserved2) == 352);
};

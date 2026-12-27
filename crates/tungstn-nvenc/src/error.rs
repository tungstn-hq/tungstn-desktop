//! Error types and NVENC status-code mapping.

use thiserror::Error;

use crate::ffi::sys;

/// Errors produced while dynamically loading, probing, configuring, or encoding with NVENC.
#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum NvencError {
    /// The platform NVENC runtime library (`libnvidia-encode.so.1` or `nvEncodeAPI64.dll`)
    /// could not be loaded or is missing required entry points.
    #[error("NVENC runtime library not found or incomplete: {0}")]
    LibraryNotFound(String),

    /// The installed NVIDIA driver supports a maximum NvEncodeAPI version older than 12.1.
    #[error(
        "NVIDIA driver max NVENC API version {max_major}.{max_minor} is older than required 12.1"
    )]
    UnsupportedDriverApi {
        /// Maximum major NvEncodeAPI version reported by the driver.
        max_major: u32,
        /// Maximum minor NvEncodeAPI version reported by the driver.
        max_minor: u32,
    },

    /// NVENC rejected an API or structure version (`NV_ENC_ERR_INVALID_VERSION`).
    #[error("NVENC rejected API or structure version during {op}: {detail}")]
    InvalidApiVersion {
        /// NVENC operation that failed.
        op: &'static str,
        /// Optional diagnostic detail from `nvEncGetLastErrorString`.
        detail: String,
    },

    /// Session limit reached or device memory exhausted (`NV_ENC_ERR_OUT_OF_MEMORY` or
    /// `NV_ENC_ERR_INCOMPATIBLE_CLIENT_KEY`).
    #[error("NVENC session limit reached or out of memory during {op}: {detail}")]
    SessionLimitOrOom {
        /// NVENC operation that failed.
        op: &'static str,
        /// Optional diagnostic detail from `nvEncGetLastErrorString`.
        detail: String,
    },

    /// Underlying graphics/CUDA device was lost (`NV_ENC_ERR_DEVICE_NOT_EXIST`).
    #[error("NVENC graphics or CUDA device was lost during {op}: {detail}")]
    DeviceLost {
        /// NVENC operation that failed.
        op: &'static str,
        /// Optional diagnostic detail from `nvEncGetLastErrorString`.
        detail: String,
    },

    /// Requested codec or profile is not supported or not enabled by product gating.
    #[error("NVENC codec or profile is unsupported or disabled")]
    UnsupportedCodec,

    /// Driver reported an unsupported encoder parameter (`NV_ENC_ERR_UNSUPPORTED_PARAM`).
    #[error("NVENC unsupported parameter during {op}: {detail}")]
    UnsupportedParam {
        /// NVENC operation that failed.
        op: &'static str,
        /// Optional diagnostic detail from `nvEncGetLastErrorString`.
        detail: String,
    },

    /// Waiting for an encoded frame completion event timed out.
    #[error("NVENC encode completion timed out")]
    Timeout,

    /// Encoded output violated Tungstn's WebRTC H.264 or AV1 bitstream contract.
    #[error("NVENC bitstream contract violation: {0}")]
    BitstreamContract(String),

    /// Caller supplied an invalid session, rate, resource, or slot configuration.
    #[error("invalid NVENC configuration: {0}")]
    InvalidConfig(String),

    /// Session was quarantined after a timeout or device loss and can no longer be used.
    #[error("NVENC session is poisoned and quarantined")]
    Poisoned,

    /// Other NVENC driver error status.
    #[error("NVENC API error in {op} (status {status}): {detail}")]
    Api {
        /// NVENC operation that failed.
        op: &'static str,
        /// Raw `NVENCSTATUS` integer code.
        status: u32,
        /// Optional diagnostic detail from `nvEncGetLastErrorString`.
        detail: String,
    },
}

impl NvencError {
    /// Returns `true` when initialization may automatically retry with fallback tuning/multipass.
    pub(crate) const fn is_retryable_init_param_error(&self) -> bool {
        matches!(
            self,
            Self::UnsupportedParam { .. }
                | Self::Api {
                    status: sys::NV_ENC_ERR_INVALID_PARAM,
                    ..
                }
        )
    }

    /// Returns `true` when this error indicates the session should be treated as fallback-eligible
    /// at startup or quarantined if observed mid-stream.
    pub const fn is_device_or_session_fatal(&self) -> bool {
        matches!(
            self,
            Self::DeviceLost { .. }
                | Self::SessionLimitOrOom { .. }
                | Self::InvalidApiVersion { .. }
                | Self::Timeout
                | Self::Poisoned
        )
    }
}

/// Maps a non-success `NVENCSTATUS` code into a structured [`NvencError`].
pub(crate) fn map_status(op: &'static str, status: u32, detail: Option<String>) -> NvencError {
    let detail = detail
        .filter(|text| !text.trim().is_empty())
        .unwrap_or_else(|| status_name(status).to_owned());
    match status {
        sys::NV_ENC_ERR_OUT_OF_MEMORY | sys::NV_ENC_ERR_INCOMPATIBLE_CLIENT_KEY => {
            NvencError::SessionLimitOrOom { op, detail }
        }
        sys::NV_ENC_ERR_DEVICE_NOT_EXIST => NvencError::DeviceLost { op, detail },
        sys::NV_ENC_ERR_INVALID_VERSION => NvencError::InvalidApiVersion { op, detail },
        sys::NV_ENC_ERR_UNSUPPORTED_PARAM => NvencError::UnsupportedParam { op, detail },
        other => NvencError::Api {
            op,
            status: other,
            detail,
        },
    }
}

/// Returns a human-readable symbol name for a known `NVENCSTATUS` code.
pub(crate) const fn status_name(status: u32) -> &'static str {
    match status {
        sys::NV_ENC_SUCCESS => "NV_ENC_SUCCESS",
        sys::NV_ENC_ERR_NO_ENCODE_DEVICE => "NV_ENC_ERR_NO_ENCODE_DEVICE",
        sys::NV_ENC_ERR_UNSUPPORTED_DEVICE => "NV_ENC_ERR_UNSUPPORTED_DEVICE",
        sys::NV_ENC_ERR_INVALID_ENCODERDEVICE => "NV_ENC_ERR_INVALID_ENCODERDEVICE",
        sys::NV_ENC_ERR_INVALID_DEVICE => "NV_ENC_ERR_INVALID_DEVICE",
        sys::NV_ENC_ERR_DEVICE_NOT_EXIST => "NV_ENC_ERR_DEVICE_NOT_EXIST",
        sys::NV_ENC_ERR_INVALID_PTR => "NV_ENC_ERR_INVALID_PTR",
        sys::NV_ENC_ERR_INVALID_EVENT => "NV_ENC_ERR_INVALID_EVENT",
        sys::NV_ENC_ERR_INVALID_PARAM => "NV_ENC_ERR_INVALID_PARAM",
        sys::NV_ENC_ERR_INVALID_CALL => "NV_ENC_ERR_INVALID_CALL",
        sys::NV_ENC_ERR_OUT_OF_MEMORY => "NV_ENC_ERR_OUT_OF_MEMORY",
        sys::NV_ENC_ERR_ENCODER_NOT_INITIALIZED => "NV_ENC_ERR_ENCODER_NOT_INITIALIZED",
        sys::NV_ENC_ERR_UNSUPPORTED_PARAM => "NV_ENC_ERR_UNSUPPORTED_PARAM",
        sys::NV_ENC_ERR_LOCK_BUSY => "NV_ENC_ERR_LOCK_BUSY",
        sys::NV_ENC_ERR_NOT_ENOUGH_BUFFER => "NV_ENC_ERR_NOT_ENOUGH_BUFFER",
        sys::NV_ENC_ERR_INVALID_VERSION => "NV_ENC_ERR_INVALID_VERSION",
        sys::NV_ENC_ERR_MAP_FAILED => "NV_ENC_ERR_MAP_FAILED",
        sys::NV_ENC_ERR_NEED_MORE_INPUT => "NV_ENC_ERR_NEED_MORE_INPUT",
        sys::NV_ENC_ERR_ENCODER_BUSY => "NV_ENC_ERR_ENCODER_BUSY",
        sys::NV_ENC_ERR_EVENT_NOT_REGISTERD => "NV_ENC_ERR_EVENT_NOT_REGISTERD",
        sys::NV_ENC_ERR_GENERIC => "NV_ENC_ERR_GENERIC",
        sys::NV_ENC_ERR_INCOMPATIBLE_CLIENT_KEY => "NV_ENC_ERR_INCOMPATIBLE_CLIENT_KEY",
        sys::NV_ENC_ERR_UNIMPLEMENTED => "NV_ENC_ERR_UNIMPLEMENTED",
        sys::NV_ENC_ERR_RESOURCE_REGISTER_FAILED => "NV_ENC_ERR_RESOURCE_REGISTER_FAILED",
        sys::NV_ENC_ERR_RESOURCE_NOT_REGISTERED => "NV_ENC_ERR_RESOURCE_NOT_REGISTERED",
        sys::NV_ENC_ERR_RESOURCE_NOT_MAPPED => "NV_ENC_ERR_RESOURCE_NOT_MAPPED",
        sys::NV_ENC_ERR_NEED_MORE_OUTPUT => "NV_ENC_ERR_NEED_MORE_OUTPUT",
        _ => "NV_ENC_ERR_UNKNOWN",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_critical_nvenc_status_codes_to_typed_variants() {
        assert!(matches!(
            map_status("open", sys::NV_ENC_ERR_OUT_OF_MEMORY, None),
            NvencError::SessionLimitOrOom { op: "open", .. }
        ));
        assert!(matches!(
            map_status("open", sys::NV_ENC_ERR_INCOMPATIBLE_CLIENT_KEY, None),
            NvencError::SessionLimitOrOom { op: "open", .. }
        ));
        assert!(matches!(
            map_status("encode", sys::NV_ENC_ERR_DEVICE_NOT_EXIST, None),
            NvencError::DeviceLost { op: "encode", .. }
        ));
        assert!(matches!(
            map_status("init", sys::NV_ENC_ERR_INVALID_VERSION, None),
            NvencError::InvalidApiVersion { op: "init", .. }
        ));
        assert!(matches!(
            map_status("init", sys::NV_ENC_ERR_UNSUPPORTED_PARAM, None),
            NvencError::UnsupportedParam { op: "init", .. }
        ));
        assert!(
            map_status("init", sys::NV_ENC_ERR_INVALID_PARAM, None).is_retryable_init_param_error()
        );
        assert!(
            map_status("init", sys::NV_ENC_ERR_UNSUPPORTED_PARAM, None)
                .is_retryable_init_param_error()
        );
        assert!(
            !map_status("init", sys::NV_ENC_ERR_DEVICE_NOT_EXIST, None)
                .is_retryable_init_param_error()
        );
    }
}

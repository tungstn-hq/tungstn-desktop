//! Linux screen-capture implementation for Tungstn's native video worker.
//!
//! The supported capture boundary is XDG Desktop Portal ScreenCast plus its restricted PipeWire
//! remote. This crate intentionally contains no direct X11 capture implementation.

#![cfg(target_os = "linux")]

mod dmabuf;
mod encoder;
mod pipewire;
mod portal;

pub use dmabuf::{DmaBufFrame, DmaBufFrameError, DmaBufObject, DmaBufPlane};
pub use encoder::{
    LinuxNvencDeviceCapabilities, LinuxNvencEncoderConfig, LinuxNvencEncoderError,
    LinuxNvencEncoderSession, LinuxNvencInputPath, LinuxNvencProbeIssue, LinuxNvencProbeReport,
    VaapiAv1EncoderConfig, VaapiAv1EncoderError, VaapiAv1EncoderSelection, VaapiAv1EncoderSession,
    VaapiAv1Output, VaapiCodecProfile, VaapiDeviceCapabilities, VaapiEncoderCapability,
    VaapiEncoderEntrypoint, VaapiH264EncoderConfig, VaapiH264EncoderError,
    VaapiH264EncoderSelection, VaapiH264EncoderSession, VaapiH264Output, VaapiInputSurface,
    VaapiProbeIssue, VaapiProbeReport, VaapiRateControl, nvenc_av1_opt_in_enabled,
    probe_linux_nvenc_capabilities, probe_vaapi_encoder_capabilities,
};
pub use pipewire::{
    CaptureMemoryType, CaptureRegion, CaptureTransform, CpuVideoFrame, DRM_FORMAT_MOD_INVALID,
    DmaBufFormatModifiers, DmaBufModifier, DmaBufModifierProbeError, DmaBufModifierReport,
    NvencPortalStartError, PipeWireCaptureError, PipeWireCaptureOptions, PipeWireCaptureSession,
    PipeWireCaptureState, PipeWireCaptureStatus, PipeWireNvencVideoCaptureSession,
    PipeWireNvencVideoConfig, PipeWireVaapiAv1Config, PipeWireVaapiH264Config,
    PipeWireVaapiVideoConfig, PipeWireVideoCaptureSession, PipeWireVideoFrame,
    PipeWireVideoPipelineMetrics, RawPixelFormat, probe_dma_buf_modifiers,
};
pub use portal::{
    PortalCapabilities, PortalCaptureError, PortalCaptureRequest, PortalCaptureSession,
    PortalCursorMode, PortalSourceKind, PortalStream,
};

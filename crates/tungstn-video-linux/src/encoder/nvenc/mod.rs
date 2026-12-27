//! Native Linux NVIDIA NVENC hardware encoding pipeline (CUDA + Vulkan 1.2 compute + SPIR-V).

pub(crate) mod capabilities;
pub(crate) mod cuda;
pub(crate) mod rgb_to_nv12_spv;
pub(crate) mod session;
pub(crate) mod vulkan_bridge;

pub use capabilities::{
    LinuxNvencDeviceCapabilities, LinuxNvencProbeIssue, LinuxNvencProbeReport,
    nvenc_av1_opt_in_enabled, probe_linux_nvenc_capabilities,
};
pub use session::{
    LinuxNvencEncoderConfig, LinuxNvencEncoderError, LinuxNvencEncoderSession, LinuxNvencInputPath,
};

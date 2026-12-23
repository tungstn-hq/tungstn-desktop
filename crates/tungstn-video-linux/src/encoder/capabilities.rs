use std::{
    ffi::OsStr,
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

use libva::{
    Display, VA_ATTRIB_NOT_SUPPORTED, VA_RC_CBR, VA_RC_CQP, VA_RC_VBR, VA_RT_FORMAT_YUV420,
    VAConfigAttrib, VAConfigAttribType, VAEntrypoint, VAProfile,
};
use tungstn_media::{
    VideoAccelerationKind, VideoCapabilityError, VideoCodec, VideoCodecCapability,
    VideoCodecE2eeStatus, VideoCodecImplementationId, VideoCodecOperation, VideoCodecProfile,
};

const DRM_DIRECTORY: &str = "/dev/dri";
const RENDER_NODE_PREFIX: &str = "renderD";
const FIRST_RENDER_NODE: u16 = 128;

/// A VAAPI profile supported by Tungstn's initial Linux hardware encoder slice.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VaapiCodecProfile {
    H264ConstrainedBaseline,
    H264Main,
    H264High,
    Av1Profile0,
}

impl VaapiCodecProfile {
    /// The portable codec represented by this VAAPI profile.
    pub const fn codec(self) -> VideoCodec {
        match self {
            Self::H264ConstrainedBaseline | Self::H264Main | Self::H264High => VideoCodec::H264,
            Self::Av1Profile0 => VideoCodec::Av1,
        }
    }

    const fn portable(self) -> VideoCodecProfile {
        match self {
            Self::H264ConstrainedBaseline => VideoCodecProfile::H264ConstrainedBaseline,
            Self::H264Main => VideoCodecProfile::H264Main,
            Self::H264High => VideoCodecProfile::H264High,
            Self::Av1Profile0 => VideoCodecProfile::Av1Profile0,
        }
    }
}

/// A VAAPI encoder entrypoint advertised by the driver.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VaapiEncoderEntrypoint {
    Slice,
    LowPowerSlice,
}

/// A bitrate-control mode supported by one profile and entrypoint pair.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VaapiRateControl {
    ConstantBitrate,
    VariableBitrate,
    ConstantQuality,
}

/// Encoder capabilities for one VAAPI profile and entrypoint pair.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VaapiEncoderCapability {
    profile: VaapiCodecProfile,
    entrypoint: VaapiEncoderEntrypoint,
    supports_yuv420: bool,
    rate_controls: Vec<VaapiRateControl>,
}

impl VaapiEncoderCapability {
    pub const fn profile(&self) -> VaapiCodecProfile {
        self.profile
    }

    pub const fn entrypoint(&self) -> VaapiEncoderEntrypoint {
        self.entrypoint
    }

    pub const fn supports_yuv420(&self) -> bool {
        self.supports_yuv420
    }

    pub fn rate_controls(&self) -> &[VaapiRateControl] {
        &self.rate_controls
    }

    /// Whether this capability can accept the initial NV12/YUV420 real-time encode path.
    pub fn is_realtime_usable(&self) -> bool {
        self.supports_yuv420
            && self.rate_controls.iter().any(|mode| {
                matches!(
                    mode,
                    VaapiRateControl::ConstantBitrate | VaapiRateControl::VariableBitrate
                )
            })
    }
}

/// Hardware encoder capabilities reported by one DRM render node.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VaapiDeviceCapabilities {
    render_node: PathBuf,
    vendor: Option<String>,
    encoders: Vec<VaapiEncoderCapability>,
}

impl VaapiDeviceCapabilities {
    pub fn render_node(&self) -> &Path {
        &self.render_node
    }

    pub fn vendor(&self) -> Option<&str> {
        self.vendor.as_deref()
    }

    pub fn encoders(&self) -> &[VaapiEncoderCapability] {
        &self.encoders
    }

    /// Whether the device exposes a real-time-usable path for `codec`.
    pub fn supports_codec(&self, codec: VideoCodec) -> bool {
        self.encoders
            .iter()
            .any(|encoder| encoder.profile().codec() == codec && encoder.is_realtime_usable())
    }
}

/// A non-fatal problem encountered while probing one VAAPI render node.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VaapiProbeIssue {
    render_node: PathBuf,
    detail: String,
}

impl VaapiProbeIssue {
    pub fn render_node(&self) -> &Path {
        &self.render_node
    }

    pub fn detail(&self) -> &str {
        &self.detail
    }
}

/// Complete VAAPI encoder inventory, including partial probe failures.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct VaapiProbeReport {
    devices: Vec<VaapiDeviceCapabilities>,
    issues: Vec<VaapiProbeIssue>,
}

/// Preferred real-time H.264 encoder on one probed render node.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VaapiH264EncoderSelection {
    render_node: PathBuf,
    entrypoint: VaapiEncoderEntrypoint,
    profile: VideoCodecProfile,
}

/// Preferred real-time AV1 Profile 0 encoder on one probed render node.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VaapiAv1EncoderSelection {
    render_node: PathBuf,
    entrypoint: VaapiEncoderEntrypoint,
    profile: VideoCodecProfile,
}

impl VaapiAv1EncoderSelection {
    pub fn render_node(&self) -> &Path {
        &self.render_node
    }

    pub const fn entrypoint(&self) -> VaapiEncoderEntrypoint {
        self.entrypoint
    }

    pub const fn profile(&self) -> VideoCodecProfile {
        self.profile
    }
}

impl VaapiH264EncoderSelection {
    pub fn render_node(&self) -> &Path {
        &self.render_node
    }

    pub const fn entrypoint(&self) -> VaapiEncoderEntrypoint {
        self.entrypoint
    }

    pub const fn profile(&self) -> VideoCodecProfile {
        self.profile
    }
}

impl VaapiProbeReport {
    pub fn devices(&self) -> &[VaapiDeviceCapabilities] {
        &self.devices
    }

    pub fn issues(&self) -> &[VaapiProbeIssue] {
        &self.issues
    }

    /// Whether any render node exposes a real-time-usable path for `codec`.
    pub fn supports_codec(&self, codec: VideoCodec) -> bool {
        self.devices
            .iter()
            .any(|device| device.supports_codec(codec))
    }

    /// Select the first render node's WebRTC-compatible constrained-baseline encoder, preferring
    /// low-power encode when the device exposes both VAAPI entrypoints.
    ///
    /// LiveKit's H.264 sender preference negotiates `profile-level-id=42e01f`. Publishing Main or
    /// High profile access units under that payload type produces an undecodable RTP stream.
    pub fn preferred_h264_encoder(&self) -> Option<VaapiH264EncoderSelection> {
        self.devices.iter().find_map(|device| {
            device
                .encoders
                .iter()
                .filter(|encoder| {
                    encoder.is_realtime_usable()
                        && encoder.profile == VaapiCodecProfile::H264ConstrainedBaseline
                })
                .max_by_key(|encoder| encoder.entrypoint == VaapiEncoderEntrypoint::LowPowerSlice)
                .map(|encoder| VaapiH264EncoderSelection {
                    render_node: device.render_node.clone(),
                    entrypoint: encoder.entrypoint,
                    profile: encoder.profile.portable(),
                })
        })
    }

    /// Select the first render node's real-time AV1 Profile 0 encoder, preferring low-power
    /// encode. Profile 0 is the 8-bit 4:2:0 path accepted by the shared NV12 bridge.
    pub fn preferred_av1_encoder(&self) -> Option<VaapiAv1EncoderSelection> {
        self.devices.iter().find_map(|device| {
            device
                .encoders
                .iter()
                .filter(|encoder| {
                    encoder.is_realtime_usable()
                        && encoder.profile == VaapiCodecProfile::Av1Profile0
                })
                .max_by_key(|encoder| encoder.entrypoint == VaapiEncoderEntrypoint::LowPowerSlice)
                .map(|encoder| VaapiAv1EncoderSelection {
                    render_node: device.render_node.clone(),
                    entrypoint: encoder.entrypoint,
                    profile: encoder.profile.portable(),
                })
        })
    }

    /// Translate usable VAAPI encoders into Tungstn's platform-neutral capability model.
    pub fn portable_encoder_capabilities(
        &self,
    ) -> Result<Vec<VideoCodecCapability>, VideoCapabilityError> {
        let mut capabilities = Vec::new();
        for device in &self.devices {
            for codec in [VideoCodec::H264, VideoCodec::Av1] {
                let profiles = device
                    .encoders
                    .iter()
                    .filter(|encoder| {
                        encoder.is_realtime_usable() && encoder.profile().codec() == codec
                    })
                    .map(|encoder| encoder.profile().portable())
                    .collect::<Vec<_>>();
                if profiles.is_empty() {
                    continue;
                }

                let render_node = device.render_node.to_string_lossy();
                let implementation_id = VideoCodecImplementationId::new(format!(
                    "linux.vaapi.{}:{render_node}",
                    portable_codec_id(codec)
                ))?;
                let display_name = device
                    .vendor()
                    .filter(|vendor| !vendor.trim().is_empty())
                    .map_or_else(
                        || "VA-API hardware encoder".to_owned(),
                        |vendor| format!("{vendor} VA-API encoder"),
                    );
                capabilities.push(VideoCodecCapability::new(
                    implementation_id,
                    display_name,
                    codec,
                    profiles,
                    [VideoCodecOperation::Encode],
                    VideoAccelerationKind::Hardware,
                    VideoCodecE2eeStatus::Unverified,
                )?);
            }
        }
        Ok(capabilities)
    }
}

const fn portable_codec_id(codec: VideoCodec) -> &'static str {
    match codec {
        VideoCodec::H264 => "h264",
        VideoCodec::H265 => "h265",
        VideoCodec::Vp8 => "vp8",
        VideoCodec::Vp9 => "vp9",
        VideoCodec::Av1 => "av1",
    }
}

/// Probe every DRM render node for the H.264 and AV1 VAAPI encoder paths Tungstn can use.
pub fn probe_vaapi_encoder_capabilities() -> VaapiProbeReport {
    let render_nodes = match discover_render_nodes() {
        Ok(nodes) => nodes,
        Err(error) => {
            return VaapiProbeReport {
                devices: Vec::new(),
                issues: vec![VaapiProbeIssue {
                    render_node: PathBuf::from(DRM_DIRECTORY),
                    detail: format!("could not enumerate DRM render nodes: {error}"),
                }],
            };
        }
    };

    let mut report = VaapiProbeReport::default();
    for render_node in render_nodes {
        match Display::open_drm_display(&render_node) {
            Ok(display) => probe_display(&render_node, display, &mut report),
            Err(error) => report.issues.push(VaapiProbeIssue {
                render_node,
                detail: format!("could not open VAAPI display: {error}"),
            }),
        }
    }
    report
}

fn discover_render_nodes() -> std::io::Result<Vec<PathBuf>> {
    let mut nodes = fs::read_dir(DRM_DIRECTORY)?
        .map(|entry| entry.map(|entry| entry.path()))
        .collect::<Result<Vec<_>, _>>()?;
    nodes.retain(|path| path.file_name().is_some_and(is_drm_render_node_name));
    nodes.sort_unstable();
    Ok(nodes)
}

fn is_drm_render_node_name(name: &OsStr) -> bool {
    name.to_str()
        .and_then(|name| name.strip_prefix(RENDER_NODE_PREFIX))
        .and_then(|suffix| suffix.parse::<u16>().ok())
        .is_some_and(|index| index >= FIRST_RENDER_NODE)
}

fn probe_display(render_node: &Path, display: Arc<Display>, report: &mut VaapiProbeReport) {
    let profiles = match display.query_config_profiles() {
        Ok(profiles) => profiles,
        Err(error) => {
            report.issues.push(VaapiProbeIssue {
                render_node: render_node.to_owned(),
                detail: format!("could not query VAAPI profiles: {error}"),
            });
            return;
        }
    };

    let mut encoders = Vec::new();
    for (profile, va_profile) in supported_profiles() {
        if !profiles.contains(&va_profile) {
            continue;
        }
        let entrypoints = match display.query_config_entrypoints(va_profile) {
            Ok(entrypoints) => entrypoints,
            Err(error) => {
                report.issues.push(VaapiProbeIssue {
                    render_node: render_node.to_owned(),
                    detail: format!("could not query {profile:?} entrypoints: {error}"),
                });
                continue;
            }
        };

        for (entrypoint, va_entrypoint) in supported_entrypoints() {
            if !entrypoints.contains(&va_entrypoint) {
                continue;
            }
            match probe_encoder_capability(&display, profile, entrypoint, va_profile, va_entrypoint)
            {
                Ok(capability) => encoders.push(capability),
                Err(error) => report.issues.push(VaapiProbeIssue {
                    render_node: render_node.to_owned(),
                    detail: format!(
                        "could not query {profile:?}/{entrypoint:?} attributes: {error}"
                    ),
                }),
            }
        }
    }

    report.devices.push(VaapiDeviceCapabilities {
        render_node: render_node.to_owned(),
        vendor: display.query_vendor_string().ok(),
        encoders,
    });
}

fn probe_encoder_capability(
    display: &Display,
    profile: VaapiCodecProfile,
    entrypoint: VaapiEncoderEntrypoint,
    va_profile: VAProfile::Type,
    va_entrypoint: VAEntrypoint::Type,
) -> Result<VaapiEncoderCapability, libva::VaError> {
    let mut attributes = [
        VAConfigAttrib {
            type_: VAConfigAttribType::VAConfigAttribRTFormat,
            value: 0,
        },
        VAConfigAttrib {
            type_: VAConfigAttribType::VAConfigAttribRateControl,
            value: 0,
        },
    ];
    display.get_config_attributes(va_profile, va_entrypoint, &mut attributes)?;

    let rt_formats = supported_attribute_value(attributes[0].value);
    let rate_control_mask = supported_attribute_value(attributes[1].value);
    let rate_controls = rate_control_mask.map_or_else(Vec::new, rate_controls_from_mask);

    Ok(VaapiEncoderCapability {
        profile,
        entrypoint,
        supports_yuv420: rt_formats.is_some_and(|formats| formats & VA_RT_FORMAT_YUV420 != 0),
        rate_controls,
    })
}

fn supported_attribute_value(value: u32) -> Option<u32> {
    (value != VA_ATTRIB_NOT_SUPPORTED).then_some(value)
}

fn rate_controls_from_mask(mask: u32) -> Vec<VaapiRateControl> {
    [
        (VA_RC_CBR, VaapiRateControl::ConstantBitrate),
        (VA_RC_VBR, VaapiRateControl::VariableBitrate),
        (VA_RC_CQP, VaapiRateControl::ConstantQuality),
    ]
    .into_iter()
    .filter_map(|(flag, mode)| (mask & flag != 0).then_some(mode))
    .collect()
}

fn supported_profiles() -> [(VaapiCodecProfile, VAProfile::Type); 4] {
    [
        (
            VaapiCodecProfile::H264ConstrainedBaseline,
            VAProfile::VAProfileH264ConstrainedBaseline,
        ),
        (VaapiCodecProfile::H264Main, VAProfile::VAProfileH264Main),
        (VaapiCodecProfile::H264High, VAProfile::VAProfileH264High),
        (
            VaapiCodecProfile::Av1Profile0,
            VAProfile::VAProfileAV1Profile0,
        ),
    ]
}

fn supported_entrypoints() -> [(VaapiEncoderEntrypoint, VAEntrypoint::Type); 2] {
    [
        (
            VaapiEncoderEntrypoint::LowPowerSlice,
            VAEntrypoint::VAEntrypointEncSliceLP,
        ),
        (
            VaapiEncoderEntrypoint::Slice,
            VAEntrypoint::VAEntrypointEncSlice,
        ),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn render_node_names_require_the_drm_render_range() {
        assert!(is_drm_render_node_name(OsStr::new("renderD128")));
        assert!(is_drm_render_node_name(OsStr::new("renderD191")));
        assert!(!is_drm_render_node_name(OsStr::new("card0")));
        assert!(!is_drm_render_node_name(OsStr::new("renderD127")));
        assert!(!is_drm_render_node_name(OsStr::new("renderD12x")));
    }

    #[test]
    fn realtime_encoding_requires_yuv420_and_bitrate_control() {
        let mut capability = VaapiEncoderCapability {
            profile: VaapiCodecProfile::Av1Profile0,
            entrypoint: VaapiEncoderEntrypoint::LowPowerSlice,
            supports_yuv420: true,
            rate_controls: vec![VaapiRateControl::ConstantQuality],
        };
        assert!(!capability.is_realtime_usable());

        capability
            .rate_controls
            .push(VaapiRateControl::VariableBitrate);
        assert!(capability.is_realtime_usable());

        capability.supports_yuv420 = false;
        assert!(!capability.is_realtime_usable());
    }

    #[test]
    fn report_support_requires_a_usable_device_path() {
        let report = VaapiProbeReport {
            devices: vec![VaapiDeviceCapabilities {
                render_node: PathBuf::from("/dev/dri/renderD128"),
                vendor: Some("test driver".to_owned()),
                encoders: vec![VaapiEncoderCapability {
                    profile: VaapiCodecProfile::H264ConstrainedBaseline,
                    entrypoint: VaapiEncoderEntrypoint::Slice,
                    supports_yuv420: true,
                    rate_controls: vec![VaapiRateControl::ConstantBitrate],
                }],
            }],
            issues: Vec::new(),
        };

        assert!(report.supports_codec(VideoCodec::H264));
        assert!(!report.supports_codec(VideoCodec::Av1));
    }

    #[test]
    fn portable_capabilities_group_usable_profiles_by_device_and_codec() {
        let report = VaapiProbeReport {
            devices: vec![VaapiDeviceCapabilities {
                render_node: PathBuf::from("/dev/dri/renderD128"),
                vendor: Some("Test driver".to_owned()),
                encoders: vec![
                    VaapiEncoderCapability {
                        profile: VaapiCodecProfile::H264ConstrainedBaseline,
                        entrypoint: VaapiEncoderEntrypoint::LowPowerSlice,
                        supports_yuv420: true,
                        rate_controls: vec![VaapiRateControl::ConstantBitrate],
                    },
                    VaapiEncoderCapability {
                        profile: VaapiCodecProfile::H264Main,
                        entrypoint: VaapiEncoderEntrypoint::Slice,
                        supports_yuv420: true,
                        rate_controls: vec![VaapiRateControl::ConstantBitrate],
                    },
                    VaapiEncoderCapability {
                        profile: VaapiCodecProfile::H264Main,
                        entrypoint: VaapiEncoderEntrypoint::LowPowerSlice,
                        supports_yuv420: true,
                        rate_controls: vec![VaapiRateControl::VariableBitrate],
                    },
                    VaapiEncoderCapability {
                        profile: VaapiCodecProfile::Av1Profile0,
                        entrypoint: VaapiEncoderEntrypoint::LowPowerSlice,
                        supports_yuv420: true,
                        rate_controls: vec![VaapiRateControl::ConstantQuality],
                    },
                ],
            }],
            issues: Vec::new(),
        };

        let capabilities = report
            .portable_encoder_capabilities()
            .expect("probe data should map to portable capabilities");

        assert_eq!(capabilities.len(), 1);
        let h264 = &capabilities[0];
        assert_eq!(h264.codec(), VideoCodec::H264);
        assert_eq!(
            h264.profiles(),
            &[
                VideoCodecProfile::H264ConstrainedBaseline,
                VideoCodecProfile::H264Main
            ]
        );
        assert_eq!(
            h264.implementation_id().as_str(),
            "linux.vaapi.h264:/dev/dri/renderD128"
        );
        assert_eq!(h264.display_name(), "Test driver VA-API encoder");
        assert_eq!(h264.acceleration(), VideoAccelerationKind::Hardware);
        assert_eq!(h264.e2ee_status(), VideoCodecE2eeStatus::Unverified);
        assert!(h264.supports(VideoCodecOperation::Encode));

        let selection = report
            .preferred_h264_encoder()
            .expect("usable H.264 path should be selected");
        assert_eq!(selection.render_node(), Path::new("/dev/dri/renderD128"));
        assert_eq!(
            selection.profile(),
            VideoCodecProfile::H264ConstrainedBaseline
        );
        assert_eq!(
            selection.entrypoint(),
            VaapiEncoderEntrypoint::LowPowerSlice
        );
    }

    #[test]
    fn web_rtc_h264_selection_rejects_main_and_high_only_devices() {
        let report = VaapiProbeReport {
            devices: vec![VaapiDeviceCapabilities {
                render_node: PathBuf::from("/dev/dri/renderD128"),
                vendor: None,
                encoders: vec![VaapiEncoderCapability {
                    profile: VaapiCodecProfile::H264High,
                    entrypoint: VaapiEncoderEntrypoint::LowPowerSlice,
                    supports_yuv420: true,
                    rate_controls: vec![VaapiRateControl::ConstantBitrate],
                }],
            }],
            issues: Vec::new(),
        };

        assert_eq!(report.preferred_h264_encoder(), None);
    }

    #[test]
    fn rate_control_masks_map_only_supported_modes() {
        assert_eq!(
            rate_controls_from_mask(VA_RC_CBR | VA_RC_CQP),
            vec![
                VaapiRateControl::ConstantBitrate,
                VaapiRateControl::ConstantQuality,
            ]
        );
    }
}

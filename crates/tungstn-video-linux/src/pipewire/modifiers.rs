use std::{
    fs::{File, OpenOptions},
    path::{Path, PathBuf},
};

use gbm::AsRaw as _;
use khronos_egl as egl;
use thiserror::Error;

use crate::dmabuf::MAX_DRM_PLANES;

use super::RawPixelFormat;

const EGL_PLATFORM_GBM_KHR: egl::Enum = 0x31D7;
const EGL_DMA_BUF_IMPORT: &str = "EGL_EXT_image_dma_buf_import";
const EGL_DMA_BUF_IMPORT_MODIFIERS: &str = "EGL_EXT_image_dma_buf_import_modifiers";

/// The DRM sentinel for importing a DMA-BUF without an explicit modifier.
pub const DRM_FORMAT_MOD_INVALID: u64 = (1_u64 << 56) - 1;
/// The DRM modifier for a linear image layout.
#[cfg(test)]
const DRM_FORMAT_MOD_LINEAR: u64 = 0;

/// One EGL-advertised DMA-BUF modifier for a packed capture format.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DmaBufModifier {
    value: u64,
    external_only: bool,
    plane_count: u32,
}

impl DmaBufModifier {
    pub const fn value(self) -> u64 {
        self.value
    }

    pub const fn is_external_only(self) -> bool {
        self.external_only
    }

    /// Number of DRM planes/SPA data blocks required by this format modifier.
    pub const fn plane_count(self) -> u32 {
        self.plane_count
    }
}

/// DMA-BUF modifiers that the selected GPU can import for one PipeWire format.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DmaBufFormatModifiers {
    format: RawPixelFormat,
    modifiers: Vec<DmaBufModifier>,
}

impl DmaBufFormatModifiers {
    pub const fn format(&self) -> RawPixelFormat {
        self.format
    }

    pub fn modifiers(&self) -> &[DmaBufModifier] {
        &self.modifiers
    }
}

/// Exact DMA-BUF import inventory for one DRM render node.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DmaBufModifierReport {
    render_node: PathBuf,
    formats: Vec<DmaBufFormatModifiers>,
}

impl DmaBufModifierReport {
    pub fn render_node(&self) -> &Path {
        &self.render_node
    }

    pub fn formats(&self) -> &[DmaBufFormatModifiers] {
        &self.formats
    }

    pub fn modifiers_for(&self, format: RawPixelFormat) -> Option<&[DmaBufModifier]> {
        self.formats
            .iter()
            .find(|candidate| candidate.format == format)
            .map(DmaBufFormatModifiers::modifiers)
    }

    pub fn supports(&self, format: RawPixelFormat, modifier: u64) -> bool {
        self.modifiers_for(format).is_some_and(|modifiers| {
            modifiers
                .iter()
                .any(|candidate| candidate.value == modifier)
        })
    }
}

/// Probe EGL on the same DRM render node selected for VAAPI encoding.
pub fn probe_dma_buf_modifiers(
    render_node: impl AsRef<Path>,
) -> Result<DmaBufModifierReport, DmaBufModifierProbeError> {
    let render_node = render_node.as_ref();
    let file = open_render_node(render_node)?;
    let gbm = gbm::Device::new(file).map_err(|source| DmaBufModifierProbeError::GbmDevice {
        render_node: render_node.to_path_buf(),
        source,
    })?;
    let egl = ffi::load_egl().map_err(DmaBufModifierProbeError::EglLoad)?;
    let display = ffi::get_gbm_display(&egl, gbm.as_raw_mut().cast())
        .map_err(DmaBufModifierProbeError::EglDisplay)?;
    let initialized = InitializedDisplay::new(egl, display, gbm)?;
    initialized.require_extension(EGL_DMA_BUF_IMPORT)?;
    initialized.require_extension(EGL_DMA_BUF_IMPORT_MODIFIERS)?;

    let query = ffi::DmaBufQuery::load(&initialized.egl)?;
    let supported_formats = query.formats(&initialized.egl, initialized.display)?;
    let mut formats = Vec::new();
    for format in RawPixelFormat::ALL {
        if !supported_formats.contains(&format.drm_fourcc()) {
            continue;
        }
        let gbm_format = gbm::Format::try_from(format.drm_fourcc()).map_err(|error| {
            DmaBufModifierProbeError::Query {
                operation: "modifier plane-count query",
                detail: format!(
                    "DRM format 0x{:08x} is not recognized by GBM: {error}",
                    format.drm_fourcc()
                ),
            }
        })?;
        let modifiers = query
            .modifiers(&initialized.egl, initialized.display, format.drm_fourcc())?
            .into_iter()
            .filter_map(|(value, external_only)| {
                let plane_count = initialized
                    .gbm
                    .format_modifier_plane_count(gbm_format, gbm::Modifier::from(value))?;
                Some(DmaBufModifier {
                    value,
                    external_only,
                    plane_count,
                })
            })
            .collect::<Vec<_>>();
        let mut modifiers = safe_explicit_modifiers(modifiers);
        // EGL_EXT_image_dma_buf_import guarantees the legacy import form where modifier
        // attributes are omitted. Advertise that as the final fallback, matching OBS and giving
        // portal producers permission to use their legacy GBM allocator when every explicit
        // modifier allocation fails. Packed RGB formats use one DRM plane on that path.
        modifiers.push(DmaBufModifier {
            value: DRM_FORMAT_MOD_INVALID,
            external_only: false,
            plane_count: 1,
        });
        formats.push(DmaBufFormatModifiers { format, modifiers });
    }

    Ok(DmaBufModifierReport {
        render_node: render_node.to_path_buf(),
        formats,
    })
}

fn safe_explicit_modifiers(mut modifiers: Vec<DmaBufModifier>) -> Vec<DmaBufModifier> {
    // The descriptor path must know the exact number of planes before PipeWire allocates buffers.
    // GBM returning zero (or more planes than EGL can describe) is therefore unsupported. The
    // conversion shader uses a regular sampler2D, so external-only modifiers remain excluded until
    // a samplerExternalOES variant is implemented. Linear and vendor-specific tiled layouts are
    // safe here because EGL/Mesa imports the compositor buffer; it is never passed to VAAPI.
    modifiers.retain(|modifier| {
        modifier.value != DRM_FORMAT_MOD_INVALID
            && !modifier.external_only
            && (1..=MAX_DRM_PLANES as u32).contains(&modifier.plane_count)
    });
    // Drivers may return duplicate rows for a format/modifier pair.
    modifiers.sort_unstable_by_key(|modifier| modifier.value);
    modifiers.dedup_by_key(|modifier| modifier.value);
    modifiers
}

fn open_render_node(render_node: &Path) -> Result<File, DmaBufModifierProbeError> {
    OpenOptions::new()
        .read(true)
        .write(true)
        .open(render_node)
        .map_err(|source| DmaBufModifierProbeError::RenderNodeOpen {
            render_node: render_node.to_path_buf(),
            source,
        })
}

type EglInstance = egl::DynamicInstance<egl::EGL1_5>;

struct InitializedDisplay {
    egl: EglInstance,
    display: egl::Display,
    gbm: gbm::Device<File>,
}

impl InitializedDisplay {
    fn new(
        egl: EglInstance,
        display: egl::Display,
        gbm: gbm::Device<File>,
    ) -> Result<Self, DmaBufModifierProbeError> {
        egl.initialize(display)
            .map_err(|error| DmaBufModifierProbeError::EglInitialize(format!("{error:?}")))?;
        Ok(Self { egl, display, gbm })
    }

    fn require_extension(&self, required: &'static str) -> Result<(), DmaBufModifierProbeError> {
        let extensions = self
            .egl
            .query_string(Some(self.display), egl::EXTENSIONS)
            .map_err(|error| DmaBufModifierProbeError::EglExtensions(format!("{error:?}")))?;
        let supported = extensions
            .to_bytes()
            .split(|byte| byte.is_ascii_whitespace())
            .any(|extension| extension == required.as_bytes());
        supported
            .then_some(())
            .ok_or(DmaBufModifierProbeError::MissingExtension(required))
    }
}

impl Drop for InitializedDisplay {
    fn drop(&mut self) {
        let _ = self.egl.terminate(self.display);
    }
}

#[derive(Debug, Error)]
pub enum DmaBufModifierProbeError {
    #[error("could not open DRM render node {render_node}: {source}")]
    RenderNodeOpen {
        render_node: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("could not create a GBM device for {render_node}: {source}")]
    GbmDevice {
        render_node: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("could not load EGL 1.5: {0}")]
    EglLoad(String),
    #[error("could not create an EGL GBM display: {0}")]
    EglDisplay(String),
    #[error("could not initialize the EGL GBM display: {0}")]
    EglInitialize(String),
    #[error("could not query EGL display extensions: {0}")]
    EglExtensions(String),
    #[error("EGL display does not support required extension {0}")]
    MissingExtension(&'static str),
    #[error("EGL display does not expose required function {0}")]
    MissingFunction(&'static str),
    #[error("EGL DMA-BUF {operation} failed: {detail}")]
    Query {
        operation: &'static str,
        detail: String,
    },
    #[error("EGL DMA-BUF {operation} returned invalid item count {count}")]
    InvalidCount { operation: &'static str, count: i32 },
}

mod ffi {
    #![allow(
        unsafe_code,
        reason = "EGL exposes DMA-BUF modifier discovery only through dynamically loaded C extension functions"
    )]

    use std::{ffi::c_void, ptr};

    use khronos_egl as egl;

    use super::{DmaBufModifierProbeError, EGL_PLATFORM_GBM_KHR, EglInstance};

    const MAX_DRIVER_ITEMS: i32 = 4_096;
    const QUERY_FORMATS: &str = "eglQueryDmaBufFormatsEXT";
    const QUERY_MODIFIERS: &str = "eglQueryDmaBufModifiersEXT";

    type QueryFormats = unsafe extern "system" fn(
        egl::EGLDisplay,
        egl::Int,
        *mut egl::Int,
        *mut egl::Int,
    ) -> egl::Boolean;
    type QueryModifiers = unsafe extern "system" fn(
        egl::EGLDisplay,
        egl::Int,
        egl::Int,
        *mut u64,
        *mut egl::Boolean,
        *mut egl::Int,
    ) -> egl::Boolean;

    pub(super) fn load_egl() -> Result<EglInstance, String> {
        // SAFETY: khronos-egl validates all required EGL 1.5 symbols before returning the instance.
        unsafe { EglInstance::load_required() }.map_err(|error| format!("{error:?}"))
    }

    pub(super) fn get_gbm_display(
        egl: &EglInstance,
        gbm_device: *mut c_void,
    ) -> Result<egl::Display, String> {
        // SAFETY: the pointer belongs to a live `gbm::Device` and remains live for the display's
        // entire lifetime. The attribute list contains only EGL's required terminator.
        unsafe { egl.get_platform_display(EGL_PLATFORM_GBM_KHR, gbm_device, &[egl::ATTRIB_NONE]) }
            .map_err(|error| format!("{error:?}"))
    }

    pub(super) struct DmaBufQuery {
        formats: QueryFormats,
        modifiers: QueryModifiers,
    }

    impl DmaBufQuery {
        pub(super) fn load(egl: &EglInstance) -> Result<Self, DmaBufModifierProbeError> {
            let formats = egl
                .get_proc_address(QUERY_FORMATS)
                .ok_or(DmaBufModifierProbeError::MissingFunction(QUERY_FORMATS))?;
            let modifiers = egl
                .get_proc_address(QUERY_MODIFIERS)
                .ok_or(DmaBufModifierProbeError::MissingFunction(QUERY_MODIFIERS))?;
            // SAFETY: the extension was verified before this function is called, and EGL returned
            // these addresses for the exact extension function names and ABI signatures above.
            let formats =
                unsafe { std::mem::transmute::<extern "system" fn(), QueryFormats>(formats) };
            // SAFETY: same argument as for `formats`; this is the specified modifiers signature.
            let modifiers =
                unsafe { std::mem::transmute::<extern "system" fn(), QueryModifiers>(modifiers) };
            Ok(Self { formats, modifiers })
        }

        pub(super) fn formats(
            &self,
            egl: &EglInstance,
            display: egl::Display,
        ) -> Result<Vec<u32>, DmaBufModifierProbeError> {
            let mut count = 0;
            // SAFETY: `count` is valid output storage and a null formats pointer is required for
            // the first count-only query.
            let succeeded =
                unsafe { (self.formats)(display.as_ptr(), 0, ptr::null_mut(), &mut count) };
            ensure_success(egl, succeeded, "format count query")?;
            let count = valid_count("format count query", count)?;
            let mut formats = vec![0_i32; count];
            let mut written = i32::try_from(count).unwrap_or(MAX_DRIVER_ITEMS);
            // SAFETY: `formats` has `count` initialized slots and `written` is valid output storage.
            let succeeded = unsafe {
                (self.formats)(
                    display.as_ptr(),
                    written,
                    formats.as_mut_ptr(),
                    &mut written,
                )
            };
            ensure_success(egl, succeeded, "format query")?;
            let written = valid_written("format query", written, formats.len())?;
            formats.truncate(written);
            Ok(formats.into_iter().map(|format| format as u32).collect())
        }

        pub(super) fn modifiers(
            &self,
            egl: &EglInstance,
            display: egl::Display,
            format: u32,
        ) -> Result<Vec<(u64, bool)>, DmaBufModifierProbeError> {
            let format = i32::try_from(format).map_err(|_| DmaBufModifierProbeError::Query {
                operation: "modifier query",
                detail: format!("DRM format 0x{format:08x} does not fit EGLint"),
            })?;
            let mut count = 0;
            // SAFETY: `count` is valid output storage and both arrays are null for the count query.
            let succeeded = unsafe {
                (self.modifiers)(
                    display.as_ptr(),
                    format,
                    0,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    &mut count,
                )
            };
            ensure_success(egl, succeeded, "modifier count query")?;
            let count = valid_count("modifier count query", count)?;
            let mut modifiers = vec![0_u64; count];
            let mut external_only = vec![0_u32; count];
            let mut written = i32::try_from(count).unwrap_or(MAX_DRIVER_ITEMS);
            // SAFETY: both vectors have `count` initialized slots and `written` is valid output
            // storage. EGL writes no more than the supplied count.
            let succeeded = unsafe {
                (self.modifiers)(
                    display.as_ptr(),
                    format,
                    written,
                    modifiers.as_mut_ptr(),
                    external_only.as_mut_ptr(),
                    &mut written,
                )
            };
            ensure_success(egl, succeeded, "modifier query")?;
            let written = valid_written("modifier query", written, modifiers.len())?;
            modifiers.truncate(written);
            external_only.truncate(written);
            Ok(modifiers
                .into_iter()
                .zip(external_only)
                .map(|(modifier, external_only)| (modifier, external_only == egl::TRUE))
                .collect())
        }
    }

    fn ensure_success(
        egl: &EglInstance,
        succeeded: egl::Boolean,
        operation: &'static str,
    ) -> Result<(), DmaBufModifierProbeError> {
        if succeeded == egl::TRUE {
            return Ok(());
        }
        Err(DmaBufModifierProbeError::Query {
            operation,
            detail: egl.get_error().map_or_else(
                || "unknown EGL error".to_owned(),
                |error| format!("{error:?}"),
            ),
        })
    }

    fn valid_count(operation: &'static str, count: i32) -> Result<usize, DmaBufModifierProbeError> {
        if !(0..=MAX_DRIVER_ITEMS).contains(&count) {
            return Err(DmaBufModifierProbeError::InvalidCount { operation, count });
        }
        Ok(count as usize)
    }

    fn valid_written(
        operation: &'static str,
        written: i32,
        capacity: usize,
    ) -> Result<usize, DmaBufModifierProbeError> {
        let written = valid_count(operation, written)?;
        if written > capacity {
            return Err(DmaBufModifierProbeError::InvalidCount {
                operation,
                count: i32::try_from(written).unwrap_or(i32::MAX),
            });
        }
        Ok(written)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_extension_matching_does_not_accept_prefixes() {
        let extensions = b"EGL_EXT_image_dma_buf_import EGL_EXT_other";
        assert!(
            extensions
                .split(|byte| byte.is_ascii_whitespace())
                .any(|extension| extension == EGL_DMA_BUF_IMPORT.as_bytes())
        );
        assert!(
            !extensions
                .split(|byte| byte.is_ascii_whitespace())
                .any(|extension| extension == EGL_DMA_BUF_IMPORT_MODIFIERS.as_bytes())
        );
    }

    #[test]
    fn regular_texture_modifiers_keep_linear_and_tiled_layouts() {
        let tiled = 0x0100_0000_0000_0001;
        let modifiers = safe_explicit_modifiers(vec![
            DmaBufModifier {
                value: DRM_FORMAT_MOD_LINEAR,
                external_only: false,
                plane_count: 1,
            },
            DmaBufModifier {
                value: DRM_FORMAT_MOD_INVALID,
                external_only: false,
                plane_count: 1,
            },
            DmaBufModifier {
                value: tiled,
                external_only: true,
                plane_count: 2,
            },
            DmaBufModifier {
                value: tiled,
                external_only: false,
                plane_count: 2,
            },
        ]);

        assert_eq!(
            modifiers,
            vec![
                DmaBufModifier {
                    value: DRM_FORMAT_MOD_LINEAR,
                    external_only: false,
                    plane_count: 1,
                },
                DmaBufModifier {
                    value: tiled,
                    external_only: false,
                    plane_count: 2,
                }
            ]
        );
    }

    #[test]
    fn amd_modifiers_are_kept_for_egl_import() {
        let dcc = 0x0200_0000_0008_2305;
        let tiled = 0x0200_0000_0000_0305;
        let modifiers = safe_explicit_modifiers(vec![
            DmaBufModifier {
                value: dcc,
                external_only: false,
                plane_count: 1,
            },
            DmaBufModifier {
                value: tiled,
                external_only: false,
                plane_count: 1,
            },
        ]);

        assert_eq!(modifiers.len(), 2);
        assert!(modifiers.iter().any(|modifier| modifier.value == dcc));
        assert!(modifiers.iter().any(|modifier| modifier.value == tiled));
    }

    #[test]
    fn linear_layout_is_kept_for_egl_import() {
        let modifiers = safe_explicit_modifiers(vec![
            DmaBufModifier {
                value: DRM_FORMAT_MOD_INVALID,
                external_only: false,
                plane_count: 1,
            },
            DmaBufModifier {
                value: DRM_FORMAT_MOD_LINEAR,
                external_only: false,
                plane_count: 1,
            },
        ]);

        assert_eq!(
            modifiers,
            vec![DmaBufModifier {
                value: DRM_FORMAT_MOD_LINEAR,
                external_only: false,
                plane_count: 1,
            }]
        );
    }

    #[test]
    fn modifiers_outside_egl_descriptor_plane_limit_are_rejected() {
        let tiled = 0x0100_0000_0000_0001;
        let modifiers = safe_explicit_modifiers(vec![DmaBufModifier {
            value: tiled,
            external_only: false,
            plane_count: MAX_DRM_PLANES as u32 + 1,
        }]);

        assert!(modifiers.is_empty());
    }

    #[test]
    fn modifier_report_matches_only_the_filtered_format_inventory() {
        let tiled = 0x0100_0000_0000_0001;
        let report = DmaBufModifierReport {
            render_node: PathBuf::from("/dev/dri/renderD128"),
            formats: vec![DmaBufFormatModifiers {
                format: RawPixelFormat::Bgra,
                modifiers: vec![DmaBufModifier {
                    value: tiled,
                    external_only: false,
                    plane_count: 2,
                }],
            }],
        };

        assert!(report.supports(RawPixelFormat::Bgra, tiled));
        assert!(!report.supports(RawPixelFormat::Bgra, DRM_FORMAT_MOD_LINEAR));
        assert!(!report.supports(RawPixelFormat::Rgba, tiled));
    }

    #[test]
    fn linux_invalid_modifier_has_the_drm_reserved_value() {
        assert_eq!(DRM_FORMAT_MOD_INVALID, 0x00ff_ffff_ffff_ffff);
    }

    #[test]
    fn implicit_modifier_is_appended_after_explicit_layouts() {
        let explicit = DmaBufModifier {
            value: 0x0200_0000_0008_2305,
            external_only: false,
            plane_count: 1,
        };
        let mut modifiers = safe_explicit_modifiers(vec![explicit]);
        modifiers.push(DmaBufModifier {
            value: DRM_FORMAT_MOD_INVALID,
            external_only: false,
            plane_count: 1,
        });

        assert_eq!(
            modifiers,
            vec![
                explicit,
                DmaBufModifier {
                    value: DRM_FORMAT_MOD_INVALID,
                    external_only: false,
                    plane_count: 1,
                }
            ]
        );
    }

    #[test]
    #[ignore = "requires a real DRM render node with a GBM/EGL DMA-BUF implementation"]
    fn active_vaapi_device_reports_dma_buf_modifiers() {
        let vaapi = crate::probe_vaapi_encoder_capabilities();
        let device = vaapi
            .devices()
            .first()
            .expect("test host must expose a VAAPI render node");
        let report = probe_dma_buf_modifiers(device.render_node())
            .expect("selected VAAPI device should expose EGL DMA-BUF modifiers");
        assert_eq!(report.render_node(), device.render_node());
        assert!(!report.formats().is_empty());
        assert!(report.formats().iter().all(|format| {
            !format.modifiers().is_empty()
                && format.modifiers().iter().all(|modifier| {
                    !modifier.is_external_only()
                        && (1..=MAX_DRM_PLANES as u32).contains(&modifier.plane_count())
                })
                && format
                    .modifiers()
                    .last()
                    .is_some_and(|modifier| modifier.value() == DRM_FORMAT_MOD_INVALID)
        }));
        let formats = super::super::params::enum_formats(
            super::super::PipeWireCaptureOptions::default(),
            None,
            Some(&report),
            super::super::params::FormatMemoryPolicy::DmaBufOnly,
        )
        .expect("hardware-only format offers should serialize");
        assert_eq!(formats.len(), report.formats().len());
        assert!(
            formats
                .iter()
                .all(|bytes| libspa::pod::Pod::from_bytes(bytes).is_some())
        );
    }
}

use std::{os::fd::AsRawFd as _, rc::Rc, sync::Arc};

use libva::{
    _VAProcColorStandardType_VAProcColorStandardBT709,
    _VAProcColorStandardType_VAProcColorStandardSRGB, BufferType, Display,
    ExternalBufferDescriptor, GenericValue, MemoryType, Picture, PictureEnd, ProcColorProperties,
    ProcPipelineParameterBuffer, Surface, UsageHint, VA_FILTER_SCALING_HQ, VA_FOURCC_BGRA,
    VA_FOURCC_BGRX, VA_FOURCC_NV12, VA_FOURCC_RGBA, VA_FOURCC_RGBX, VA_RT_FORMAT_RGB32,
    VADRMPRIMESurfaceDescriptor, VADRMPRIMESurfaceDescriptorLayer,
    VADRMPRIMESurfaceDescriptorObject, VAEntrypoint, VAProfile, VASurfaceAttribType,
    VASurfaceStatus,
};
use thiserror::Error;

use crate::DmaBufFrame;

use super::VaapiInputSurface;

/// Optional VA video-processing RGB-to-NV12/scaling backend.
///
/// Actual DRM-PRIME modifier compatibility is tested by the first submitted frame. Callers retain
/// the EGL shader backend and switch to it permanently if submission is rejected by the driver.
pub(crate) struct VaapiVppBridge {
    display: Arc<Display>,
    context: Rc<libva::Context>,
}

impl VaapiVppBridge {
    pub(crate) fn open(
        display: Arc<Display>,
        output_width: u32,
        output_height: u32,
    ) -> Result<Self, VaapiVppError> {
        let entrypoints = display
            .query_config_entrypoints(VAProfile::VAProfileNone)
            .map_err(|error| VaapiVppError::operation("VPP entrypoint query", error))?;
        if !entrypoints.contains(&VAEntrypoint::VAEntrypointVideoProc) {
            return Err(VaapiVppError::Unsupported);
        }
        let mut config = display
            .create_config(
                Vec::new(),
                VAProfile::VAProfileNone,
                VAEntrypoint::VAEntrypointVideoProc,
            )
            .map_err(|error| VaapiVppError::operation("VPP configuration", error))?;
        let formats = config
            .query_surface_attributes_by_type(VASurfaceAttribType::VASurfaceAttribPixelFormat)
            .map_err(|error| VaapiVppError::operation("VPP pixel-format query", error))?;
        if !formats
            .iter()
            .any(|value| matches!(value, GenericValue::Integer(format) if *format as u32 == VA_FOURCC_NV12))
        {
            return Err(VaapiVppError::Unsupported);
        }
        let context = display
            .create_context::<()>(&config, output_width, output_height, None, true)
            .map_err(|error| VaapiVppError::operation("VPP context creation", error))?;
        Ok(Self { display, context })
    }

    pub(crate) fn submit(
        &self,
        input: DmaBufFrame,
        output: VaapiInputSurface,
    ) -> Result<VaapiVppConversion, VaapiVppError> {
        let source_fourcc = va_fourcc(input.drm_fourcc())
            .ok_or(VaapiVppError::UnsupportedFormat(input.drm_fourcc()))?;
        let mut sources = self
            .display
            .create_surfaces(
                VA_RT_FORMAT_RGB32,
                Some(source_fourcc),
                input.width(),
                input.height(),
                Some(UsageHint::USAGE_HINT_VPP_READ),
                vec![input],
            )
            .map_err(|error| VaapiVppError::operation("VPP DRM-PRIME source import", error))?;
        let source = sources
            .pop()
            .expect("one VPP source descriptor creates one VA surface");
        // VA-API defines null regions as the complete source and output surfaces. Keep them null:
        // cros-libva shallow-copies these pointers into the VA buffer, so owned rectangles would be
        // released before vaRenderPicture consumes them.
        let parameters = ProcPipelineParameterBuffer::new(
            source.id(),
            None,
            _VAProcColorStandardType_VAProcColorStandardSRGB as u8,
            None,
            0,
            _VAProcColorStandardType_VAProcColorStandardBT709 as u8,
            0,
            VA_FILTER_SCALING_HQ,
            None,
            None,
            None,
            0,
            None,
            0,
            None,
            0,
            0,
            ProcColorProperties::default(),
            ProcColorProperties::default(),
            0,
            None,
        );
        let buffer = self
            .context
            .create_buffer(BufferType::ProcPipelineParameter(parameters))
            .map_err(|error| VaapiVppError::operation("VPP parameter buffer creation", error))?;
        let mut picture = Picture::new(0, Rc::clone(&self.context), output);
        picture.add_buffer(buffer);
        let picture = picture
            .begin()
            .map_err(|error| VaapiVppError::operation("VPP begin", error))?
            .render()
            .map_err(|error| VaapiVppError::operation("VPP render", error))?
            .end()
            .map_err(|error| VaapiVppError::operation("VPP end", error))?;
        Ok(VaapiVppConversion {
            picture,
            _source: source,
        })
    }
}

pub(crate) struct VaapiVppConversion {
    picture: Picture<PictureEnd, VaapiInputSurface>,
    _source: Surface<DmaBufFrame>,
}

impl VaapiVppConversion {
    pub(crate) fn is_complete(&self) -> Result<bool, VaapiVppError> {
        let status = self
            .picture
            .surface::<()>()
            .query_status()
            .map_err(|error| VaapiVppError::operation("VPP completion query", error))?;
        Ok(status == VASurfaceStatus::VASurfaceReady)
    }

    pub(crate) fn finish(self) -> Result<VaapiInputSurface, VaapiVppError> {
        let picture = self.picture.sync().map_err(|(error, _)| {
            VaapiVppError::operation("completed VPP surface synchronization", error)
        })?;
        picture
            .take_surface()
            .map_err(|_| VaapiVppError::Operation {
                operation: "completed VPP surface reclaim",
                detail: "VPP picture retained an unexpected surface reference".to_owned(),
            })
    }
}

impl ExternalBufferDescriptor for DmaBufFrame {
    const MEMORY_TYPE: MemoryType = MemoryType::DrmPrime2;
    type DescriptorAttribute = VADRMPRIMESurfaceDescriptor;

    fn va_surface_attribute(&mut self) -> Self::DescriptorAttribute {
        let mut descriptor = VADRMPRIMESurfaceDescriptor {
            fourcc: va_fourcc(self.drm_fourcc()).unwrap_or(self.drm_fourcc()),
            width: self.width(),
            height: self.height(),
            num_objects: self.objects().len() as u32,
            objects: [VADRMPRIMESurfaceDescriptorObject::default(); 4],
            num_layers: 1,
            layers: [VADRMPRIMESurfaceDescriptorLayer::default(); 4],
        };
        for (destination, object) in descriptor.objects.iter_mut().zip(self.objects()) {
            *destination = VADRMPRIMESurfaceDescriptorObject {
                fd: object.file().as_raw_fd(),
                size: object.size().min(u64::from(u32::MAX)) as u32,
                drm_format_modifier: object.modifier(),
            };
        }
        descriptor.layers[0].drm_format = self.drm_fourcc();
        descriptor.layers[0].num_planes = self.planes().len() as u32;
        for (index, plane) in self.planes().iter().copied().enumerate() {
            descriptor.layers[0].object_index[index] = plane.object_index() as u32;
            descriptor.layers[0].offset[index] = plane.offset();
            descriptor.layers[0].pitch[index] = plane.pitch();
        }
        descriptor
    }
}

fn va_fourcc(drm_fourcc: u32) -> Option<u32> {
    match drm_fourcc.to_le_bytes() {
        [b'X', b'R', b'2', b'4'] => Some(VA_FOURCC_BGRX),
        [b'A', b'R', b'2', b'4'] => Some(VA_FOURCC_BGRA),
        [b'X', b'B', b'2', b'4'] => Some(VA_FOURCC_RGBX),
        [b'A', b'B', b'2', b'4'] => Some(VA_FOURCC_RGBA),
        _ => None,
    }
}

#[derive(Debug, Error)]
pub(crate) enum VaapiVppError {
    #[error("VAAPI video processing is unavailable")]
    Unsupported,
    #[error("VAAPI VPP cannot import DRM format 0x{0:08x}")]
    UnsupportedFormat(u32),
    #[error("{operation} failed: {detail}")]
    Operation {
        operation: &'static str,
        detail: String,
    },
}

impl VaapiVppError {
    fn operation(operation: &'static str, error: impl ToString) -> Self {
        Self::Operation {
            operation,
            detail: error.to_string(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_pipewire_drm_formats_to_va_rgb_formats() {
        assert_eq!(
            va_fourcc(u32::from_le_bytes(*b"XR24")),
            Some(VA_FOURCC_BGRX)
        );
        assert_eq!(
            va_fourcc(u32::from_le_bytes(*b"AR24")),
            Some(VA_FOURCC_BGRA)
        );
        assert_eq!(
            va_fourcc(u32::from_le_bytes(*b"XB24")),
            Some(VA_FOURCC_RGBX)
        );
        assert_eq!(
            va_fourcc(u32::from_le_bytes(*b"AB24")),
            Some(VA_FOURCC_RGBA)
        );
    }

    #[test]
    #[ignore = "requires an active DRM render node with VAAPI video processing"]
    fn active_vaapi_device_exposes_vpp_context() {
        let display = Display::open_drm_display(std::path::Path::new("/dev/dri/renderD128"))
            .expect("test host must expose renderD128");
        VaapiVppBridge::open(display, 1_920, 1_080)
            .expect("active VAAPI device should expose NV12 VPP output");
    }
}

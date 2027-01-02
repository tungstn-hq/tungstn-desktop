use std::os::fd::{FromRawFd, OwnedFd};

use libva::{
    DrmPrimeSurfaceDescriptor, DrmPrimeSurfaceDescriptorLayer, DrmPrimeSurfaceDescriptorObject,
    Surface, VA_FOURCC_NV12, VADRMPRIMESurfaceDescriptor,
};
use thiserror::Error;

const DRM_FORMAT_R8: u32 = u32::from_le_bytes(*b"R8  ");
const DRM_FORMAT_GR88: u32 = u32::from_le_bytes(*b"GR88");

pub(super) fn export_nv12_write_only(
    surface: &Surface<()>,
) -> Result<DrmPrimeSurfaceDescriptor, VaSurfaceExportError> {
    let descriptor = ffi::export_write_only(surface)?;
    validate_nv12_descriptor(&descriptor, surface.size())?;
    Ok(descriptor)
}

fn validate_nv12_descriptor(
    descriptor: &DrmPrimeSurfaceDescriptor,
    expected_size: (u32, u32),
) -> Result<(), VaSurfaceExportError> {
    if descriptor.fourcc != VA_FOURCC_NV12 {
        return Err(VaSurfaceExportError::UnexpectedFourcc(descriptor.fourcc));
    }
    if (descriptor.width, descriptor.height) != expected_size {
        return Err(VaSurfaceExportError::UnexpectedDimensions {
            expected: expected_size,
            actual: (descriptor.width, descriptor.height),
        });
    }
    if descriptor.objects.is_empty() || descriptor.objects.len() > 4 {
        return Err(VaSurfaceExportError::InvalidObjectCount(
            descriptor.objects.len(),
        ));
    }
    if descriptor.layers.len() != 2 {
        return Err(VaSurfaceExportError::InvalidLayerCount(
            descriptor.layers.len(),
        ));
    }
    for (layer_index, layer) in descriptor.layers.iter().enumerate() {
        let expected_format = [DRM_FORMAT_R8, DRM_FORMAT_GR88][layer_index];
        if layer.drm_format != expected_format {
            return Err(VaSurfaceExportError::UnexpectedLayerFormat {
                layer_index,
                expected: expected_format,
                actual: layer.drm_format,
            });
        }
        if layer.num_planes != 1 {
            return Err(VaSurfaceExportError::InvalidLayerPlaneCount {
                layer_index,
                plane_count: layer.num_planes,
            });
        }
        let object_index = usize::from(layer.object_index[0]);
        if object_index >= descriptor.objects.len() {
            return Err(VaSurfaceExportError::InvalidObjectIndex {
                layer_index,
                object_index,
                object_count: descriptor.objects.len(),
            });
        }
        if layer.pitch[0] == 0 {
            return Err(VaSurfaceExportError::ZeroPitch(layer_index));
        }
    }
    Ok(())
}

#[derive(Debug, Error, PartialEq, Eq)]
pub(crate) enum VaSurfaceExportError {
    #[error("VA surface export failed with status {0}")]
    VaStatus(i32),
    #[error("VA surface export returned {0} objects; expected 1..=4")]
    InvalidObjectCount(usize),
    #[error("VA surface export returned {0} layers; NV12 requires two separate layers")]
    InvalidLayerCount(usize),
    #[error("VA surface export returned invalid DMA-BUF file descriptors")]
    InvalidFileDescriptors,
    #[error("VA surface export returned unexpected fourcc 0x{0:08x}")]
    UnexpectedFourcc(u32),
    #[error("VA surface export returned {actual:?}; expected {expected:?}")]
    UnexpectedDimensions {
        expected: (u32, u32),
        actual: (u32, u32),
    },
    #[error("VA surface export layer {layer_index} has {plane_count} planes; expected one")]
    InvalidLayerPlaneCount {
        layer_index: usize,
        plane_count: u32,
    },
    #[error(
        "VA surface export layer {layer_index} has DRM format 0x{actual:08x}; expected 0x{expected:08x}"
    )]
    UnexpectedLayerFormat {
        layer_index: usize,
        expected: u32,
        actual: u32,
    },
    #[error(
        "VA surface export layer {layer_index} references object {object_index}, but only {object_count} exist"
    )]
    InvalidObjectIndex {
        layer_index: usize,
        object_index: usize,
        object_count: usize,
    },
    #[error("VA surface export layer {0} has zero pitch")]
    ZeroPitch(usize),
}

mod ffi {
    #![allow(
        unsafe_code,
        reason = "cros-libva does not expose write-only separate-layer export flags; this module owns every returned VA DMA-BUF descriptor"
    )]

    use std::{ffi::c_void, os::fd::RawFd};

    use super::*;

    pub(super) fn export_write_only(
        surface: &Surface<()>,
    ) -> Result<DrmPrimeSurfaceDescriptor, VaSurfaceExportError> {
        let mut descriptor = VADRMPRIMESurfaceDescriptor::default();
        // SAFETY: the display and surface ID belong to the live `Surface`; `descriptor` is valid
        // output storage for the requested DRM PRIME 2 representation.
        let status = unsafe {
            libva::vaExportSurfaceHandle(
                surface.display().handle(),
                surface.id(),
                libva::VA_SURFACE_ATTRIB_MEM_TYPE_DRM_PRIME_2,
                libva::VA_EXPORT_SURFACE_WRITE_ONLY | libva::VA_EXPORT_SURFACE_SEPARATE_LAYERS,
                (&mut descriptor as *mut VADRMPRIMESurfaceDescriptor).cast::<c_void>(),
            )
        };
        if status != libva::VA_STATUS_SUCCESS as i32 {
            return Err(VaSurfaceExportError::VaStatus(status));
        }
        own_descriptor(descriptor)
    }

    fn own_descriptor(
        raw: VADRMPRIMESurfaceDescriptor,
    ) -> Result<DrmPrimeSurfaceDescriptor, VaSurfaceExportError> {
        let object_count = usize::try_from(raw.num_objects).unwrap_or(usize::MAX);
        if !(1..=raw.objects.len()).contains(&object_count) {
            return Err(VaSurfaceExportError::InvalidObjectCount(object_count));
        }
        let objects = raw.objects[..object_count]
            .iter()
            .filter_map(|object| owned_object(object.fd, object.size, object.drm_format_modifier))
            .collect::<Vec<_>>();
        if objects.len() != object_count {
            return Err(VaSurfaceExportError::InvalidFileDescriptors);
        }
        let layer_count = usize::try_from(raw.num_layers).unwrap_or(usize::MAX);
        if layer_count > raw.layers.len() {
            return Err(VaSurfaceExportError::InvalidLayerCount(layer_count));
        }
        let layers = raw.layers[..layer_count]
            .iter()
            .map(|layer| DrmPrimeSurfaceDescriptorLayer {
                drm_format: layer.drm_format,
                num_planes: layer.num_planes,
                object_index: layer
                    .object_index
                    .map(|index| u8::try_from(index).unwrap_or(u8::MAX)),
                offset: layer.offset,
                pitch: layer.pitch,
            })
            .collect();
        Ok(DrmPrimeSurfaceDescriptor {
            fourcc: raw.fourcc,
            width: raw.width,
            height: raw.height,
            objects,
            layers,
        })
    }

    fn owned_object(
        raw_fd: RawFd,
        size: u32,
        drm_format_modifier: u64,
    ) -> Option<DrmPrimeSurfaceDescriptorObject> {
        (raw_fd >= 0).then(|| DrmPrimeSurfaceDescriptorObject {
            // SAFETY: successful `vaExportSurfaceHandle` transfers ownership of every returned
            // descriptor to the caller. `OwnedFd` closes it exactly once.
            fd: unsafe { OwnedFd::from_raw_fd(raw_fd) },
            size,
            drm_format_modifier,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nv12_export_contract_requires_two_single_plane_layers() {
        let descriptor = DrmPrimeSurfaceDescriptor {
            fourcc: VA_FOURCC_NV12,
            width: 1_920,
            height: 1_080,
            objects: Vec::new(),
            layers: Vec::new(),
        };

        assert_eq!(
            validate_nv12_descriptor(&descriptor, (1_920, 1_080)),
            Err(VaSurfaceExportError::InvalidObjectCount(0))
        );
    }
}

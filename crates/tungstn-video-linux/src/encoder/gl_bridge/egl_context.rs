#![allow(
    unsafe_code,
    reason = "EGL and OpenGL DMA-BUF interop requires dynamically loaded C entry points; this module contains their ownership and lifetime boundary"
)]

use std::{
    ffi::c_void,
    fs::{File, OpenOptions},
    marker::PhantomData,
    os::fd::{AsRawFd as _, RawFd},
    path::{Path, PathBuf},
    ptr,
    rc::Rc,
};

use gbm::AsRaw as _;
use glow::HasContext as _;
use khronos_egl as egl;
use libva::DrmPrimeSurfaceDescriptor;
use thiserror::Error;

use crate::{DRM_FORMAT_MOD_INVALID, DmaBufFrame};

const EGL_PLATFORM_GBM_KHR: egl::Enum = 0x31D7;
const EGL_LINUX_DMA_BUF_EXT: egl::Enum = 0x3270;
const EGL_LINUX_DRM_FOURCC_EXT: egl::Attrib = 0x3271;
const EGL_DMA_BUF_IMPORT: &str = "EGL_EXT_image_dma_buf_import";
const EGL_DMA_BUF_IMPORT_MODIFIERS: &str = "EGL_EXT_image_dma_buf_import_modifiers";
const EGL_SURFACELESS_CONTEXT: &str = "EGL_KHR_surfaceless_context";
const GL_EGL_IMAGE: &str = "GL_OES_EGL_image";
const IMAGE_TARGET_TEXTURE: &str = "glEGLImageTargetTexture2DOES";

const PLANE_FD: [egl::Attrib; 4] = [0x3272, 0x3275, 0x3278, 0x3440];
const PLANE_OFFSET: [egl::Attrib; 4] = [0x3273, 0x3276, 0x3279, 0x3441];
const PLANE_PITCH: [egl::Attrib; 4] = [0x3274, 0x3277, 0x327A, 0x3442];
const PLANE_MODIFIER_LO: [egl::Attrib; 4] = [0x3443, 0x3445, 0x3447, 0x3449];
const PLANE_MODIFIER_HI: [egl::Attrib; 4] = [0x3444, 0x3446, 0x3448, 0x344A];

type EglInstance = egl::DynamicInstance<egl::EGL1_5>;
type ImageTargetTexture = unsafe extern "system" fn(u32, *mut c_void);

pub(super) struct EglContext {
    display: InitializedDisplay,
    context: egl::Context,
    gl: Option<glow::Context>,
    image_target_texture: ImageTargetTexture,
    _thread_bound: PhantomData<Rc<()>>,
}

impl EglContext {
    pub(super) fn open(render_node: &Path) -> Result<Self, EglContextError> {
        let display = InitializedDisplay::open(render_node)?;
        display
            .egl
            .bind_api(egl::OPENGL_ES_API)
            .map_err(|error| EglContextError::egl("OpenGL ES API binding", error))?;
        let config = display
            .egl
            .choose_first_config(display.handle, &config_attributes())
            .map_err(|error| EglContextError::egl("EGL configuration selection", error))?
            .ok_or(EglContextError::NoConfiguration)?;
        let context = display
            .egl
            .create_context(
                display.handle,
                config,
                None,
                &[egl::CONTEXT_CLIENT_VERSION, 3, egl::NONE],
            )
            .map_err(|error| EglContextError::egl("OpenGL ES context creation", error))?;
        if let Err(error) = display
            .egl
            .make_current(display.handle, None, None, Some(context))
        {
            let _ = display.egl.destroy_context(display.handle, context);
            return Err(EglContextError::egl("OpenGL ES context activation", error));
        }
        let (gl, image_target_texture) = match Self::load_gl(&display) {
            Ok(loaded) => loaded,
            Err(error) => {
                let _ = display.egl.make_current(display.handle, None, None, None);
                let _ = display.egl.destroy_context(display.handle, context);
                return Err(error);
            }
        };
        Ok(Self {
            display,
            context,
            gl: Some(gl),
            image_target_texture,
            _thread_bound: PhantomData,
        })
    }

    fn load_gl(
        display: &InitializedDisplay,
    ) -> Result<(glow::Context, ImageTargetTexture), EglContextError> {
        let Some(image_target_texture) = display.egl.get_proc_address(IMAGE_TARGET_TEXTURE) else {
            return Err(EglContextError::MissingFunction(IMAGE_TARGET_TEXTURE));
        };
        // SAFETY: EGL returned this address for the exact extension function name and ABI.
        let image_target_texture = unsafe {
            std::mem::transmute::<extern "system" fn(), ImageTargetTexture>(image_target_texture)
        };
        let gl = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            // SAFETY: the GLES context is current on this thread and EGL resolves its symbols.
            unsafe {
                glow::Context::from_loader_function_cstr(|name| {
                    name.to_str()
                        .ok()
                        .and_then(|name| display.egl.get_proc_address(name))
                        .map_or(ptr::null(), |function| {
                            (function as *const ()).cast::<c_void>()
                        })
                })
            }
        })) {
            Ok(gl) => gl,
            Err(_) => {
                return Err(EglContextError::Operation {
                    operation: "OpenGL ES symbol loading",
                    detail: "glow rejected the current context".to_owned(),
                });
            }
        };
        if !gl.supported_extensions().contains(GL_EGL_IMAGE) {
            return Err(EglContextError::MissingGlExtension(GL_EGL_IMAGE));
        }
        Ok((gl, image_target_texture))
    }

    pub(super) fn gl(&self) -> &glow::Context {
        self.gl
            .as_ref()
            .expect("EGL context retains glow until bridge teardown")
    }

    pub(super) fn import_source(
        &self,
        frame: &DmaBufFrame,
    ) -> Result<ImportedTexture<'_>, EglContextError> {
        let mut planes = Vec::with_capacity(frame.planes().len());
        for plane in frame.planes() {
            let object = frame.objects().get(plane.object_index()).ok_or_else(|| {
                EglContextError::InvalidDmaBuf(
                    "source plane references a missing object".to_owned(),
                )
            })?;
            if u64::from(plane.offset()) >= object.size() {
                return Err(EglContextError::InvalidDmaBuf(format!(
                    "source plane offset {} exceeds object size {}",
                    plane.offset(),
                    object.size()
                )));
            }
            planes.push(ImagePlane {
                fd: object.file().as_raw_fd(),
                offset: plane.offset(),
                pitch: plane.pitch(),
                modifier: object.modifier(),
            });
        }
        self.import_image(
            frame.width(),
            frame.height(),
            frame.drm_fourcc(),
            &planes,
            glow::LINEAR,
        )
    }

    pub(super) fn import_output_layer(
        &self,
        descriptor: &DrmPrimeSurfaceDescriptor,
        layer_index: usize,
        width: u32,
        height: u32,
    ) -> Result<ImportedTexture<'_>, EglContextError> {
        let layer = descriptor.layers.get(layer_index).ok_or_else(|| {
            EglContextError::InvalidDmaBuf(format!("missing NV12 layer {layer_index}"))
        })?;
        let object_index = usize::from(layer.object_index[0]);
        let object = descriptor.objects.get(object_index).ok_or_else(|| {
            EglContextError::InvalidDmaBuf(format!(
                "NV12 layer {layer_index} references missing object {object_index}"
            ))
        })?;
        if layer.offset[0] >= object.size {
            return Err(EglContextError::InvalidDmaBuf(format!(
                "NV12 layer {layer_index} offset {} exceeds object size {}",
                layer.offset[0], object.size
            )));
        }
        self.import_image(
            width,
            height,
            layer.drm_format,
            &[ImagePlane {
                fd: object.fd.as_raw_fd(),
                offset: layer.offset[0],
                pitch: layer.pitch[0],
                modifier: object.drm_format_modifier,
            }],
            glow::NEAREST,
        )
    }

    fn import_image(
        &self,
        width: u32,
        height: u32,
        drm_fourcc: u32,
        planes: &[ImagePlane],
        filter: u32,
    ) -> Result<ImportedTexture<'_>, EglContextError> {
        if planes.is_empty() || planes.len() > PLANE_FD.len() {
            return Err(EglContextError::InvalidDmaBuf(format!(
                "EGL image has {} planes; expected 1..=4",
                planes.len()
            )));
        }
        let attributes = image_attributes(width, height, drm_fourcc, planes);
        // SAFETY: EGL_LINUX_DMA_BUF_EXT requires EGL_NO_CONTEXT and a null client buffer.
        let no_context = unsafe { egl::Context::from_ptr(ptr::null_mut()) };
        // SAFETY: the DMA-BUF target ignores the client buffer and requires EGL_NO_IMAGE_KHR.
        let no_buffer = unsafe { egl::ClientBuffer::from_ptr(ptr::null_mut()) };
        let image = self
            .display
            .egl
            .create_image(
                self.display.handle,
                no_context,
                EGL_LINUX_DMA_BUF_EXT,
                no_buffer,
                &attributes,
            )
            .map_err(|error| EglContextError::egl("DMA-BUF EGLImage import", error))?;
        // SAFETY: the GLES context is current and the resulting texture remains owned here.
        let texture = match unsafe { self.gl().create_texture() } {
            Ok(texture) => texture,
            Err(detail) => {
                let _ = self.display.egl.destroy_image(self.display.handle, image);
                return Err(EglContextError::Operation {
                    operation: "OpenGL texture creation",
                    detail,
                });
            }
        };
        // SAFETY: `image` is a live EGLImage and the loaded function is the specified extension
        // entry point for binding it to the current texture.
        unsafe {
            self.gl().bind_texture(glow::TEXTURE_2D, Some(texture));
            self.gl()
                .tex_parameter_i32(glow::TEXTURE_2D, glow::TEXTURE_MIN_FILTER, filter as i32);
            self.gl()
                .tex_parameter_i32(glow::TEXTURE_2D, glow::TEXTURE_MAG_FILTER, filter as i32);
            self.gl().tex_parameter_i32(
                glow::TEXTURE_2D,
                glow::TEXTURE_WRAP_S,
                glow::CLAMP_TO_EDGE as i32,
            );
            self.gl().tex_parameter_i32(
                glow::TEXTURE_2D,
                glow::TEXTURE_WRAP_T,
                glow::CLAMP_TO_EDGE as i32,
            );
            (self.image_target_texture)(glow::TEXTURE_2D, image.as_ptr());
            self.gl().bind_texture(glow::TEXTURE_2D, None);
        }
        // SAFETY: the bridge's GLES context is current on this thread.
        let gl_error = unsafe { self.gl().get_error() };
        if gl_error != glow::NO_ERROR {
            // SAFETY: both handles were created above and are no longer bound.
            unsafe { self.gl().delete_texture(texture) };
            let _ = self.display.egl.destroy_image(self.display.handle, image);
            return Err(EglContextError::GlError {
                operation: "EGLImage texture binding",
                code: gl_error,
            });
        }
        Ok(ImportedTexture {
            context: self,
            image,
            texture,
        })
    }
}

impl Drop for EglContext {
    fn drop(&mut self) {
        let _ = self
            .display
            .egl
            .make_current(self.display.handle, None, None, Some(self.context));
        // `glow::Context` requires its native context to remain current during destruction.
        drop(self.gl.take());
        let _ = self
            .display
            .egl
            .make_current(self.display.handle, None, None, None);
        let _ = self
            .display
            .egl
            .destroy_context(self.display.handle, self.context);
    }
}

pub(super) struct ImportedTexture<'context> {
    context: &'context EglContext,
    image: egl::Image,
    texture: glow::Texture,
}

impl ImportedTexture<'_> {
    pub(super) const fn texture(&self) -> glow::Texture {
        self.texture
    }
}

impl Drop for ImportedTexture<'_> {
    fn drop(&mut self) {
        // SAFETY: the texture belongs to the still-current context and is deleted exactly once.
        unsafe { self.context.gl().delete_texture(self.texture) };
        let _ = self
            .context
            .display
            .egl
            .destroy_image(self.context.display.handle, self.image);
    }
}

struct InitializedDisplay {
    egl: EglInstance,
    handle: egl::Display,
    _gbm: gbm::Device<File>,
}

impl InitializedDisplay {
    fn open(render_node: &Path) -> Result<Self, EglContextError> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .open(render_node)
            .map_err(|source| EglContextError::RenderNodeOpen {
                render_node: render_node.to_path_buf(),
                source,
            })?;
        let gbm = gbm::Device::new(file).map_err(|source| EglContextError::GbmDevice {
            render_node: render_node.to_path_buf(),
            source,
        })?;
        // SAFETY: khronos-egl verifies that the loaded library exports the EGL 1.5 API.
        let egl = unsafe { EglInstance::load_required() }.map_err(|error| {
            EglContextError::Operation {
                operation: "EGL 1.5 loading",
                detail: error.to_string(),
            }
        })?;
        // SAFETY: the pointer belongs to `gbm`, which this struct keeps alive through termination.
        let handle = unsafe {
            egl.get_platform_display(
                EGL_PLATFORM_GBM_KHR,
                gbm.as_raw_mut().cast(),
                &[egl::ATTRIB_NONE],
            )
        }
        .map_err(|error| EglContextError::egl("GBM EGL display creation", error))?;
        egl.initialize(handle)
            .map_err(|error| EglContextError::egl("EGL display initialization", error))?;
        let initialized = Self {
            egl,
            handle,
            _gbm: gbm,
        };
        initialized.require_extension(EGL_DMA_BUF_IMPORT)?;
        initialized.require_extension(EGL_DMA_BUF_IMPORT_MODIFIERS)?;
        initialized.require_extension(EGL_SURFACELESS_CONTEXT)?;
        Ok(initialized)
    }

    fn require_extension(&self, required: &'static str) -> Result<(), EglContextError> {
        let extensions = self
            .egl
            .query_string(Some(self.handle), egl::EXTENSIONS)
            .map_err(|error| EglContextError::egl("EGL extension query", error))?;
        extensions
            .to_bytes()
            .split(|byte| byte.is_ascii_whitespace())
            .any(|extension| extension == required.as_bytes())
            .then_some(())
            .ok_or(EglContextError::MissingEglExtension(required))
    }
}

impl Drop for InitializedDisplay {
    fn drop(&mut self) {
        let _ = self.egl.terminate(self.handle);
    }
}

#[derive(Clone, Copy)]
struct ImagePlane {
    fd: RawFd,
    offset: u32,
    pitch: u32,
    modifier: u64,
}

fn image_attributes(
    width: u32,
    height: u32,
    drm_fourcc: u32,
    planes: &[ImagePlane],
) -> Vec<egl::Attrib> {
    let mut attributes = vec![
        egl::WIDTH as egl::Attrib,
        width as egl::Attrib,
        egl::HEIGHT as egl::Attrib,
        height as egl::Attrib,
        EGL_LINUX_DRM_FOURCC_EXT,
        drm_fourcc as egl::Attrib,
    ];
    for (index, plane) in planes.iter().enumerate() {
        attributes.extend_from_slice(&[
            PLANE_FD[index],
            plane.fd as egl::Attrib,
            PLANE_OFFSET[index],
            plane.offset as egl::Attrib,
            PLANE_PITCH[index],
            plane.pitch as egl::Attrib,
        ]);
        if plane.modifier != DRM_FORMAT_MOD_INVALID {
            attributes.extend_from_slice(&[
                PLANE_MODIFIER_LO[index],
                (plane.modifier & u64::from(u32::MAX)) as egl::Attrib,
                PLANE_MODIFIER_HI[index],
                (plane.modifier >> 32) as egl::Attrib,
            ]);
        }
    }
    attributes.push(egl::ATTRIB_NONE);
    attributes
}

fn config_attributes() -> [egl::Int; 3] {
    [egl::RENDERABLE_TYPE, egl::OPENGL_ES3_BIT, egl::NONE]
}

#[derive(Debug, Error)]
pub(super) enum EglContextError {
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
    #[error("EGL display does not support required extension {0}")]
    MissingEglExtension(&'static str),
    #[error("OpenGL ES does not support required extension {0}")]
    MissingGlExtension(&'static str),
    #[error("EGL display does not expose required function {0}")]
    MissingFunction(&'static str),
    #[error("EGL returned no OpenGL ES 3 configuration")]
    NoConfiguration,
    #[error("invalid DMA-BUF for EGL import: {0}")]
    InvalidDmaBuf(String),
    #[error("OpenGL {operation} failed with error 0x{code:04x}")]
    GlError { operation: &'static str, code: u32 },
    #[error("{operation} failed: {detail}")]
    Operation {
        operation: &'static str,
        detail: String,
    },
}

impl EglContextError {
    fn egl(operation: &'static str, error: egl::Error) -> Self {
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
    fn dma_buf_attributes_preserve_plane_layout_and_full_modifier() {
        let modifier = 0x0200_0000_0008_2305;
        let attributes = image_attributes(
            1_920,
            1_080,
            u32::from_le_bytes(*b"AR24"),
            &[ImagePlane {
                fd: 7,
                offset: 64,
                pitch: 7_680,
                modifier,
            }],
        );

        assert_eq!(attributes.last(), Some(&egl::ATTRIB_NONE));
        assert_eq!(attributes[1], 1_920);
        assert_eq!(attributes[3], 1_080);
        assert_eq!(attributes[7], 7);
        assert_eq!(attributes[9], 64);
        assert_eq!(attributes[11], 7_680);
        assert_eq!(attributes[13], modifier as u32 as egl::Attrib);
        assert_eq!(attributes[15], (modifier >> 32) as egl::Attrib);
    }

    #[test]
    fn implicit_dma_buf_import_omits_explicit_modifier_attributes() {
        let attributes = image_attributes(
            1_920,
            1_080,
            u32::from_le_bytes(*b"AR24"),
            &[ImagePlane {
                fd: 7,
                offset: 64,
                pitch: 7_680,
                modifier: DRM_FORMAT_MOD_INVALID,
            }],
        );

        assert_eq!(attributes.len(), 13);
        assert_eq!(attributes.last(), Some(&egl::ATTRIB_NONE));
        assert!(!attributes.contains(&PLANE_MODIFIER_LO[0]));
        assert!(!attributes.contains(&PLANE_MODIFIER_HI[0]));
    }
}

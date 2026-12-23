#![allow(
    unsafe_code,
    reason = "glow models context-bound OpenGL ES commands as unsafe; this module owns all persistent GL objects and preserves their context lifetime"
)]

mod egl_context;
mod shaders;

use std::path::Path;

use glow::HasContext as _;
use libva::Surface;
use thiserror::Error;

use crate::DmaBufFrame;

use self::{
    egl_context::{EglContext, EglContextError},
    shaders::ConversionPrograms,
};
use super::va_export::{VaSurfaceExportError, export_nv12_write_only};

/// GPU-only packed-RGB to NV12 conversion through an encoder-owned surface.
pub(crate) struct GpuRgbToNv12Bridge {
    context: EglContext,
    programs: ConversionPrograms,
    framebuffer: glow::Framebuffer,
    vertex_array: glow::VertexArray,
    output_width: i32,
    output_height: i32,
}

/// Completion marker for one asynchronously submitted RGB-to-NV12 conversion.
pub(crate) struct GpuConversionFence(glow::Fence);

impl GpuRgbToNv12Bridge {
    pub(crate) fn open(
        render_node: &Path,
        output_width: u32,
        output_height: u32,
    ) -> Result<Self, GpuRgbToNv12Error> {
        if output_width == 0
            || output_height == 0
            || !output_width.is_multiple_of(2)
            || !output_height.is_multiple_of(2)
        {
            return Err(GpuRgbToNv12Error::InvalidDimensions {
                width: output_width,
                height: output_height,
            });
        }
        let output_width_i32 =
            i32::try_from(output_width).map_err(|_| GpuRgbToNv12Error::InvalidDimensions {
                width: output_width,
                height: output_height,
            })?;
        let output_height_i32 =
            i32::try_from(output_height).map_err(|_| GpuRgbToNv12Error::InvalidDimensions {
                width: output_width,
                height: output_height,
            })?;
        let context = EglContext::open(render_node)?;
        let programs = ConversionPrograms::new(context.gl()).map_err(|detail| {
            GpuRgbToNv12Error::Operation {
                operation: "RGB-to-NV12 shader creation",
                detail,
            }
        })?;
        // SAFETY: the bridge's context is current and owns both returned objects.
        let framebuffer = match unsafe { context.gl().create_framebuffer() } {
            Ok(framebuffer) => framebuffer,
            Err(detail) => {
                programs.destroy(context.gl());
                return Err(GpuRgbToNv12Error::Operation {
                    operation: "conversion framebuffer creation",
                    detail,
                });
            }
        };
        // SAFETY: the bridge's context is current and owns the returned object.
        let vertex_array = match unsafe { context.gl().create_vertex_array() } {
            Ok(vertex_array) => vertex_array,
            Err(detail) => {
                // SAFETY: `framebuffer` belongs to this context and is not bound.
                unsafe { context.gl().delete_framebuffer(framebuffer) };
                programs.destroy(context.gl());
                return Err(GpuRgbToNv12Error::Operation {
                    operation: "conversion vertex-array creation",
                    detail,
                });
            }
        };
        Ok(Self {
            context,
            programs,
            framebuffer,
            vertex_array,
            output_width: output_width_i32,
            output_height: output_height_i32,
        })
    }

    /// Submit one PipeWire DMA-BUF into a VA encoder surface without waiting for completion.
    pub(crate) fn convert(
        &self,
        input: &DmaBufFrame,
        output: &Surface<()>,
    ) -> Result<GpuConversionFence, GpuRgbToNv12Error> {
        let descriptor = export_nv12_write_only(output)?;
        let source = self.context.import_source(input)?;
        let y = self.context.import_output_layer(
            &descriptor,
            0,
            self.output_width as u32,
            self.output_height as u32,
        )?;
        let uv = self.context.import_output_layer(
            &descriptor,
            1,
            (self.output_width / 2) as u32,
            (self.output_height / 2) as u32,
        )?;
        self.render(source.texture(), y.texture(), uv.texture())
    }

    fn render(
        &self,
        source: glow::Texture,
        y: glow::Texture,
        uv: glow::Texture,
    ) -> Result<GpuConversionFence, GpuRgbToNv12Error> {
        let gl = self.context.gl();
        // SAFETY: every object belongs to the current bridge context. Deleting imported GL
        // objects after command submission is deferred by GLES until queued references retire.
        unsafe {
            gl.disable(glow::BLEND);
            gl.disable(glow::DITHER);
            gl.disable(glow::SCISSOR_TEST);
            gl.active_texture(glow::TEXTURE0);
            gl.bind_texture(glow::TEXTURE_2D, Some(source));
            gl.bind_vertex_array(Some(self.vertex_array));
            gl.bind_framebuffer(glow::FRAMEBUFFER, Some(self.framebuffer));
        }
        let draw_result = self.draw_planes(y, uv);
        // SAFETY: all bound objects belong to the current context. Detaching before the imported
        // textures drop prevents the persistent framebuffer from retaining either VA layer.
        let fence_result = unsafe {
            let fence = gl.fence_sync(glow::SYNC_GPU_COMMANDS_COMPLETE, 0);
            gl.framebuffer_texture_2d(
                glow::FRAMEBUFFER,
                glow::COLOR_ATTACHMENT0,
                glow::TEXTURE_2D,
                None,
                0,
            );
            gl.bind_framebuffer(glow::FRAMEBUFFER, None);
            gl.bind_vertex_array(None);
            gl.bind_texture(glow::TEXTURE_2D, None);
            gl.use_program(None);
            // Make the commands and their implicit DMA-BUF read/write fences visible to the
            // producer and VAAPI without making the capture thread wait for execution.
            gl.flush();
            fence
        };
        // SAFETY: the bridge's GLES context remains current for its capture-thread lifetime.
        let gl_error = unsafe { gl.get_error() };
        let fence = fence_result.map_err(|detail| GpuRgbToNv12Error::Operation {
            operation: "RGB-to-NV12 completion fence creation",
            detail,
        })?;
        if let Err(error) = draw_result {
            // SAFETY: this fence belongs to the current context and will not be returned.
            unsafe { gl.delete_sync(fence) };
            return Err(error);
        }
        if gl_error != glow::NO_ERROR {
            // SAFETY: this fence belongs to the current context and will not be returned.
            unsafe { gl.delete_sync(fence) };
            return Err(GpuRgbToNv12Error::GlError {
                operation: "RGB-to-NV12 rendering",
                code: gl_error,
            });
        }
        Ok(GpuConversionFence(fence))
    }

    pub(crate) fn fence_is_complete(
        &self,
        fence: &GpuConversionFence,
    ) -> Result<bool, GpuRgbToNv12Error> {
        // SAFETY: the fence belongs to this current context. A zero-timeout client wait is a pure
        // readiness probe; it never stalls the PipeWire thread, and submission already flushed.
        let status = unsafe { self.context.gl().client_wait_sync(fence.0, 0, 0) };
        match status {
            glow::ALREADY_SIGNALED | glow::CONDITION_SATISFIED => Ok(true),
            glow::TIMEOUT_EXPIRED => Ok(false),
            glow::WAIT_FAILED => Err(GpuRgbToNv12Error::Operation {
                operation: "RGB-to-NV12 completion fence polling",
                detail: "glClientWaitSync returned GL_WAIT_FAILED".to_owned(),
            }),
            status => Err(GpuRgbToNv12Error::Operation {
                operation: "RGB-to-NV12 completion fence polling",
                detail: format!("glClientWaitSync returned unexpected status 0x{status:04x}"),
            }),
        }
    }

    pub(crate) fn delete_fence(&self, fence: GpuConversionFence) {
        // SAFETY: the fence was created by this current context and is deleted exactly once.
        unsafe { self.context.gl().delete_sync(fence.0) };
    }

    /// Complete queued conversion commands during pipeline teardown.
    ///
    /// This is intentionally absent from the frame path; it only protects surface destruction
    /// when a share is stopped while conversions are still in flight.
    pub(crate) fn finish_pending_work(&self) {
        // SAFETY: the bridge context is current on its owning PipeWire thread.
        unsafe { self.context.gl().finish() };
    }

    fn draw_planes(&self, y: glow::Texture, uv: glow::Texture) -> Result<(), GpuRgbToNv12Error> {
        self.attach_output(y)?;
        self.programs.bind_y(self.context.gl());
        // SAFETY: the conversion framebuffer is complete and the viewport fits its Y attachment.
        unsafe {
            self.context
                .gl()
                .viewport(0, 0, self.output_width, self.output_height);
            self.context.gl().draw_arrays(glow::TRIANGLES, 0, 3);
        }
        self.attach_output(uv)?;
        self.programs.bind_uv(
            self.context.gl(),
            self.output_width as u32,
            self.output_height as u32,
        );
        // SAFETY: the conversion framebuffer is complete and the viewport fits its UV attachment.
        unsafe {
            self.context
                .gl()
                .viewport(0, 0, self.output_width / 2, self.output_height / 2);
            self.context.gl().draw_arrays(glow::TRIANGLES, 0, 3);
        }
        Ok(())
    }

    fn attach_output(&self, texture: glow::Texture) -> Result<(), GpuRgbToNv12Error> {
        // SAFETY: the texture and framebuffer belong to the current context.
        unsafe {
            self.context.gl().framebuffer_texture_2d(
                glow::FRAMEBUFFER,
                glow::COLOR_ATTACHMENT0,
                glow::TEXTURE_2D,
                Some(texture),
                0,
            );
        }
        // SAFETY: the conversion framebuffer is bound in `render` and belongs to this context.
        let status = unsafe {
            self.context
                .gl()
                .check_framebuffer_status(glow::FRAMEBUFFER)
        };
        if status != glow::FRAMEBUFFER_COMPLETE {
            return Err(GpuRgbToNv12Error::IncompleteFramebuffer(status));
        }
        Ok(())
    }
}

impl Drop for GpuRgbToNv12Bridge {
    fn drop(&mut self) {
        self.programs.destroy(self.context.gl());
        // SAFETY: both objects belong to the still-current context and are deleted exactly once.
        unsafe {
            self.context.gl().delete_framebuffer(self.framebuffer);
            self.context.gl().delete_vertex_array(self.vertex_array);
        }
    }
}

#[derive(Debug, Error)]
pub(crate) enum GpuRgbToNv12Error {
    #[error("GPU conversion dimensions must be non-zero and even, got {width}x{height}")]
    InvalidDimensions { width: u32, height: u32 },
    #[error("EGL/OpenGL bridge operation failed: {0}")]
    Egl(String),
    #[error(transparent)]
    SurfaceExport(#[from] VaSurfaceExportError),
    #[error("RGB-to-NV12 framebuffer is incomplete: 0x{0:04x}")]
    IncompleteFramebuffer(u32),
    #[error("OpenGL {operation} failed with error 0x{code:04x}")]
    GlError { operation: &'static str, code: u32 },
    #[error("{operation} failed: {detail}")]
    Operation {
        operation: &'static str,
        detail: String,
    },
}

impl From<EglContextError> for GpuRgbToNv12Error {
    fn from(error: EglContextError) -> Self {
        Self::Egl(error.to_string())
    }
}

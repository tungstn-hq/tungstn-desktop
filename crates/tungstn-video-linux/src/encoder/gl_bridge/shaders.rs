#![allow(
    unsafe_code,
    reason = "glow exposes the OpenGL ES API as unsafe; this module owns and validates every shader object"
)]

use glow::HasContext as _;

pub(super) struct ConversionPrograms {
    y: glow::Program,
    uv: glow::Program,
    y_source: glow::UniformLocation,
    uv_source: glow::UniformLocation,
    uv_source_texel: glow::UniformLocation,
}

impl ConversionPrograms {
    pub(super) fn new(gl: &glow::Context) -> Result<Self, String> {
        let y = compile_program(gl, Y_FRAGMENT_SHADER)?;
        let uv = match compile_program(gl, UV_FRAGMENT_SHADER) {
            Ok(program) => program,
            Err(error) => {
                // SAFETY: `y` belongs to the current context and is no longer used.
                unsafe { gl.delete_program(y) };
                return Err(error);
            }
        };
        let uniforms = || {
            // SAFETY: both programs are linked and belong to the current context.
            unsafe {
                Some((
                    gl.get_uniform_location(y, "u_source")?,
                    gl.get_uniform_location(uv, "u_source")?,
                    gl.get_uniform_location(uv, "u_source_texel")?,
                ))
            }
        };
        let Some((y_source, uv_source, uv_source_texel)) = uniforms() else {
            // SAFETY: both programs belong to the current context and are no longer used.
            unsafe {
                gl.delete_program(y);
                gl.delete_program(uv);
            }
            return Err("RGB-to-NV12 shader uniforms were optimized out".to_owned());
        };
        Ok(Self {
            y,
            uv,
            y_source,
            uv_source,
            uv_source_texel,
        })
    }

    pub(super) fn bind_y(&self, gl: &glow::Context) {
        // SAFETY: the program and uniform belong to the current context.
        unsafe {
            gl.use_program(Some(self.y));
            gl.uniform_1_i32(Some(&self.y_source), 0);
        }
    }

    pub(super) fn bind_uv(&self, gl: &glow::Context, output_width: u32, output_height: u32) {
        // SAFETY: the program and uniforms belong to the current context; bridge dimensions are
        // validated as non-zero before shader creation.
        unsafe {
            gl.use_program(Some(self.uv));
            gl.uniform_1_i32(Some(&self.uv_source), 0);
            gl.uniform_2_f32(
                Some(&self.uv_source_texel),
                1.0 / output_width as f32,
                1.0 / output_height as f32,
            );
        }
    }

    pub(super) fn destroy(&self, gl: &glow::Context) {
        // SAFETY: the programs belong to the current context and the bridge calls this once.
        unsafe {
            gl.delete_program(self.y);
            gl.delete_program(self.uv);
        }
    }
}

fn compile_program(gl: &glow::Context, fragment_source: &str) -> Result<glow::Program, String> {
    // SAFETY: all handles created below remain owned by this function until the successfully
    // linked program is returned. Error paths delete every object they created.
    unsafe {
        let vertex = compile_shader(gl, glow::VERTEX_SHADER, VERTEX_SHADER)?;
        let fragment = match compile_shader(gl, glow::FRAGMENT_SHADER, fragment_source) {
            Ok(shader) => shader,
            Err(error) => {
                gl.delete_shader(vertex);
                return Err(error);
            }
        };
        let program = match gl.create_program() {
            Ok(program) => program,
            Err(error) => {
                gl.delete_shader(vertex);
                gl.delete_shader(fragment);
                return Err(format!("could not create shader program: {error}"));
            }
        };
        gl.attach_shader(program, vertex);
        gl.attach_shader(program, fragment);
        gl.link_program(program);
        let linked = gl.get_program_link_status(program);
        let log = gl.get_program_info_log(program);
        gl.detach_shader(program, vertex);
        gl.detach_shader(program, fragment);
        gl.delete_shader(vertex);
        gl.delete_shader(fragment);
        if !linked {
            gl.delete_program(program);
            return Err(format!("could not link RGB-to-NV12 shader: {log}"));
        }
        Ok(program)
    }
}

unsafe fn compile_shader(
    gl: &glow::Context,
    shader_type: u32,
    source: &str,
) -> Result<glow::Shader, String> {
    // SAFETY: the caller has a current context and deletes the returned shader after linking.
    let shader = unsafe { gl.create_shader(shader_type) }
        .map_err(|error| format!("could not create RGB-to-NV12 shader: {error}"))?;
    // SAFETY: `shader` belongs to this context and `source` remains valid for the call.
    unsafe {
        gl.shader_source(shader, source);
        gl.compile_shader(shader);
    }
    // SAFETY: querying compile state is valid for the live shader.
    if unsafe { gl.get_shader_compile_status(shader) } {
        return Ok(shader);
    }
    // SAFETY: the shader is live and is deleted exactly once on this error path.
    let log = unsafe { gl.get_shader_info_log(shader) };
    // SAFETY: the shader belongs to the current context and no program references it.
    unsafe { gl.delete_shader(shader) };
    Err(format!("could not compile RGB-to-NV12 shader: {log}"))
}

const VERTEX_SHADER: &str = r#"#version 300 es
precision highp float;
out vec2 v_source_uv;

void main() {
    vec2 corner = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
    v_source_uv = corner;
    gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}
"#;

const Y_FRAGMENT_SHADER: &str = r#"#version 300 es
precision highp float;
uniform sampler2D u_source;
in vec2 v_source_uv;
layout(location = 0) out vec4 out_color;

void main() {
    vec3 rgb = texture(u_source, v_source_uv).rgb;
    float y = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
    out_color = vec4((16.0 + 219.0 * y) / 255.0, 0.0, 0.0, 1.0);
}
"#;

const UV_FRAGMENT_SHADER: &str = r#"#version 300 es
precision highp float;
uniform sampler2D u_source;
uniform vec2 u_source_texel;
in vec2 v_source_uv;
layout(location = 0) out vec4 out_color;

void main() {
    vec2 d = 0.5 * u_source_texel;
    vec3 rgb = (
        texture(u_source, v_source_uv + vec2(-d.x, -d.y)).rgb +
        texture(u_source, v_source_uv + vec2( d.x, -d.y)).rgb +
        texture(u_source, v_source_uv + vec2(-d.x,  d.y)).rgb +
        texture(u_source, v_source_uv + vec2( d.x,  d.y)).rgb
    ) * 0.25;
    float cb = dot(rgb, vec3(-0.114572, -0.385428, 0.5));
    float cr = dot(rgb, vec3(0.5, -0.454153, -0.045847));
    vec2 uv = (vec2(128.0) + 224.0 * vec2(cb, cr)) / 255.0;
    out_color = vec4(uv, 0.0, 1.0);
}
"#;

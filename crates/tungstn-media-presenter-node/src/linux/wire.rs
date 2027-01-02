use std::{
    io,
    os::fd::{AsRawFd, OwnedFd},
};

use napi::bindgen_prelude::Buffer;
use napi_derive::napi;
use tungstn_media_presentation_protocol::{
    adjusted_remaining_render_lead_us,
    linux::{Color, DRM_I420, DRM_NV12, Frame, Preparation, Surface},
    transport,
};

#[napi(object)]
pub struct PixmapPlane {
    pub fd: i32,
    pub stride: u32,
    pub offset: u32,
    pub size: f64,
}

#[napi(object)]
pub struct NativePixmap {
    pub planes: Vec<PixmapPlane>,
    pub modifier: String,
    pub supports_zero_copy_web_gpu_import: bool,
}

#[napi(object)]
pub struct FrameColor {
    pub primaries: u32,
    pub transfer: u32,
    pub matrix: u32,
    pub full_range: Option<bool>,
}

impl From<&Color> for FrameColor {
    fn from(color: &Color) -> Self {
        Self {
            primaries: u32::from(color.primaries),
            transfer: u32::from(color.transfer),
            matrix: u32::from(color.matrix),
            full_range: color.full_range,
        }
    }
}

#[napi(object)]
pub struct LinuxPresentationFrame {
    pub protocol_version: u32,
    pub platform: String,
    pub format_namespace: String,
    pub frame_token: String,
    pub track_id: String,
    pub pixel_format: String,
    pub source_pixel_format: u32,
    pub surface_pixel_format: u32,
    pub preparation_path: String,
    pub preparation_duration_us: u32,
    pub width: u32,
    pub height: u32,
    pub visible_x: u32,
    pub visible_y: u32,
    pub visible_width: u32,
    pub visible_height: u32,
    pub rotation_degrees: u32,
    pub webrtc_render_deadline_us: i64,
    pub decode_output_webrtc_clock_us: i64,
    pub render_lead_us: i64,
    pub decode_output_monotonic_us: i64,
    pub native_receive_monotonic_us: i64,
    pub native_bridge_elapsed_us: i64,
    pub remaining_render_lead_us: i64,
    pub deadline_fallback: bool,
    pub render_deadline_epoch_us: i64,
    pub decode_output_epoch_us: i64,
    pub presentation_epoch: String,
    pub zero_cpu_readback: bool,
    pub color: FrameColor,
    pub pixels: Option<Buffer>,
    pub native_pixmap: Option<NativePixmap>,
}

pub(super) fn project(
    frame: &Frame,
    mut fds: Vec<OwnedFd>,
    received: i64,
) -> io::Result<(LinuxPresentationFrame, Vec<OwnedFd>)> {
    let lead = frame
        .webrtc_deadline_us
        .saturating_sub(frame.webrtc_clock_us);
    let remaining = adjusted_remaining_render_lead_us(lead, frame.decode_monotonic_us, received);
    let (format, fourcc, pixels, pixmap) = match &frame.surface {
        Surface::CpuI420 { size } => {
            let pixels = transport::read_pixels(fds.remove(0), *size)?;
            ("i420", DRM_I420, Some(Buffer::from(pixels)), None)
        }
        Surface::DmaBuf {
            drm_fourcc,
            objects,
            planes,
        } => {
            let modifier = objects[0].modifier;
            if objects.iter().any(|object| object.modifier != modifier) {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Electron requires a common modifier; GPU conversion required",
                ));
            }
            let mut projected = Vec::new();
            // Electron 44 duplicates each plane FD during import. Retain independent plane
            // descriptors until allReferencesReleased, including repeated DRM objects.
            for plane in planes {
                let owned = fds[plane.object_index].try_clone()?;
                projected.push(PixmapPlane {
                    fd: owned.as_raw_fd(),
                    stride: plane.stride,
                    offset: plane.offset,
                    size: objects[plane.object_index].size as f64,
                });
                fds.push(owned);
            }
            (
                if *drm_fourcc == DRM_NV12 {
                    "nv12"
                } else {
                    "bgra"
                },
                *drm_fourcc,
                None,
                Some(NativePixmap {
                    planes: projected,
                    modifier: modifier.to_string(),
                    supports_zero_copy_web_gpu_import: false,
                }),
            )
        }
    };
    let path = match frame.preparation {
        Preparation::Direct => "direct",
        Preparation::GpuConversion => "gpu-conversion",
        Preparation::CpuUpload => "cpu-upload",
        Preparation::CpuReadback => "cpu-readback",
        Preparation::CpuFrame => "cpu-frame",
    };
    let [visible_x, visible_y, visible_width, visible_height] = frame.visible;
    Ok((
        LinuxPresentationFrame {
            protocol_version: u32::from(frame.version),
            platform: "linux".into(),
            format_namespace: "drm".into(),
            frame_token: format!("{}:{}", frame.generation, frame.token),
            track_id: frame.track_id.clone(),
            pixel_format: format.into(),
            source_pixel_format: frame.source_pixel_format,
            surface_pixel_format: fourcc,
            preparation_path: path.into(),
            preparation_duration_us: frame.preparation_us,
            width: frame.width,
            height: frame.height,
            visible_x,
            visible_y,
            visible_width,
            visible_height,
            rotation_degrees: frame.rotation,
            webrtc_render_deadline_us: frame.webrtc_deadline_us,
            decode_output_webrtc_clock_us: frame.webrtc_clock_us,
            render_lead_us: lead,
            decode_output_monotonic_us: frame.decode_monotonic_us,
            native_receive_monotonic_us: received,
            native_bridge_elapsed_us: received.saturating_sub(frame.decode_monotonic_us).max(0),
            remaining_render_lead_us: remaining.unwrap_or(0),
            deadline_fallback: remaining.is_none(),
            render_deadline_epoch_us: frame.decode_epoch_us.saturating_add(lead),
            decode_output_epoch_us: frame.decode_epoch_us,
            presentation_epoch: frame.generation.to_string(),
            zero_cpu_readback: matches!(
                frame.preparation,
                Preparation::Direct | Preparation::GpuConversion
            ),
            color: (&frame.color).into(),
            pixels,
            native_pixmap: pixmap,
        },
        fds,
    ))
}

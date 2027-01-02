use napi::bindgen_prelude::Buffer;
use napi_derive::napi;
use std::os::windows::io::{AsRawHandle, OwnedHandle};
use tungstn_media_presentation_protocol::{
    adjusted_remaining_render_lead_us,
    windows::{CPU_I420, Frame},
};

#[napi(object)]
pub struct WindowsFrameColor {
    pub primaries: u32,
    pub transfer: u32,
    pub matrix: u32,
    pub full_range: Option<bool>,
}

#[napi(object)]
pub struct WindowsPresentationFrame {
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
    pub color: WindowsFrameColor,
    pub pixels: Option<Buffer>,
    pub nt_handle: Option<Buffer>,
    pub adapter_luid: Option<String>,
}

pub(crate) fn project(
    frame: &Frame,
    pixels: Option<Vec<u8>>,
    handle: Option<&OwnedHandle>,
    received: i64,
) -> WindowsPresentationFrame {
    let lead = frame
        .webrtc_deadline_us
        .saturating_sub(frame.webrtc_clock_us);
    let remaining = if frame.webrtc_deadline_us == 0 && frame.webrtc_clock_us == 0 {
        None
    } else {
        adjusted_remaining_render_lead_us(lead, frame.decode_monotonic_us, received)
    };
    WindowsPresentationFrame {
        protocol_version: u32::from(frame.version),
        platform: "windows".into(),
        format_namespace: if frame.texture.is_some() {
            "dxgi"
        } else {
            "cpu"
        }
        .into(),
        frame_token: format!("{}:{}", frame.generation, frame.token),
        track_id: frame.track_id.clone(),
        pixel_format: if frame.texture.is_some() {
            "bgra"
        } else {
            "i420"
        }
        .into(),
        source_pixel_format: frame
            .texture
            .as_ref()
            .map_or(CPU_I420, |texture| texture.source_format),
        surface_pixel_format: frame
            .texture
            .as_ref()
            .map_or(CPU_I420, |texture| texture.dxgi_format),
        preparation_path: if let Some(texture) = &frame.texture {
            if texture.cpu_upload || frame.cpu_readback {
                "cpu-upload"
            } else if texture.source_format != texture.dxgi_format {
                "gpu-conversion"
            } else {
                "direct"
            }
        } else if frame.cpu_readback {
            "cpu-readback"
        } else {
            "cpu-frame"
        }
        .into(),
        preparation_duration_us: frame.preparation_us,
        width: frame.width,
        height: frame.height,
        visible_x: 0,
        visible_y: 0,
        visible_width: frame.width,
        visible_height: frame.height,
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
        zero_cpu_readback: frame
            .texture
            .as_ref()
            .is_some_and(|texture| !texture.cpu_upload && !frame.cpu_readback),
        color: WindowsFrameColor {
            primaries: frame.color.primaries.into(),
            transfer: frame.color.transfer.into(),
            matrix: frame.color.matrix.into(),
            full_range: frame.color.full_range,
        },
        pixels: pixels.map(Into::into),
        nt_handle: handle.map(|handle| {
            (handle.as_raw_handle() as usize)
                .to_ne_bytes()
                .to_vec()
                .into()
        }),
        adapter_luid: frame
            .texture
            .as_ref()
            .map(|texture| texture.adapter_luid.clone()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tungstn_media_presentation_protocol::{
        PRESENTATION_PROTOCOL_VERSION,
        windows::{Color, i420_size},
    };

    fn sample_frame(
        webrtc_deadline_us: i64,
        webrtc_clock_us: i64,
        decode_monotonic_us: i64,
    ) -> Frame {
        Frame {
            version: PRESENTATION_PROTOCOL_VERSION,
            nonce: [0x42; 16],
            generation: 1,
            token: 7,
            track_id: "screen_share".into(),
            width: 8,
            height: 4,
            rotation: 0,
            color: Color {
                primaries: 1,
                transfer: 1,
                matrix: 1,
                full_range: Some(false),
            },
            preparation_us: 250,
            cpu_readback: true,
            webrtc_deadline_us,
            webrtc_clock_us,
            decode_monotonic_us,
            decode_epoch_us: 0,
            mapping_handle: 0,
            size: i420_size(8, 4),
            texture: None,
        }
    }

    #[test]
    fn unscheduled_zero_deadline_frame_always_sets_deadline_fallback_even_with_zero_elapsed() {
        let frame = sample_frame(0, 0, 1_000_000);
        let projected = project(&frame, None, None, 1_000_000);
        assert!(projected.deadline_fallback);
        assert_eq!(projected.remaining_render_lead_us, 0);
        assert_eq!(projected.render_lead_us, 0);
        assert_eq!(projected.native_bridge_elapsed_us, 0);
    }

    #[test]
    fn scheduled_frame_preserves_adjusted_remaining_render_lead() {
        let frame = sample_frame(20_000, 10_000, 1_000_000);
        let projected = project(&frame, None, None, 1_002_500);
        assert!(!projected.deadline_fallback);
        assert_eq!(projected.render_lead_us, 10_000);
        assert_eq!(projected.native_bridge_elapsed_us, 2_500);
        assert_eq!(projected.remaining_render_lead_us, 7_500);
    }
}

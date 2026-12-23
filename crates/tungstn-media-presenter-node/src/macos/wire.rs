use std::mem::size_of;

use mach2::message::{
    mach_msg_audit_trailer_t, mach_msg_body_t, mach_msg_header_t, mach_msg_port_descriptor_t,
};
use napi::bindgen_prelude::Buffer;
use napi_derive::napi;
use tungstn_media_presentation_protocol::{
    PresentationFrameDescriptor, PresentationPixelFormat, PresentationPreparationPath,
    adjusted_remaining_render_lead_us,
};

pub(crate) const FRAME_MESSAGE_ID: i32 = 0x5450_4631;
pub(crate) const SHUTDOWN_MESSAGE_ID: i32 = 0x5450_5354;

#[repr(C)]
pub(crate) struct FrameMessage {
    pub header: mach_msg_header_t,
    pub body: mach_msg_body_t,
    pub surface: mach_msg_port_descriptor_t,
    pub descriptor: PresentationFrameDescriptor,
}

impl FrameMessage {
    pub(crate) fn expected_size() -> u32 {
        u32::try_from(size_of::<Self>()).expect("presentation message size must fit Mach ABI")
    }
}

#[repr(C)]
pub(crate) struct FrameReceiveBuffer {
    pub message: FrameMessage,
    pub trailer: mach_msg_audit_trailer_t,
}

#[repr(C)]
pub(crate) struct ShutdownMessage {
    pub header: mach_msg_header_t,
}

#[napi(object)]
pub struct NativePresentationFrame {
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
    pub io_surface: Buffer,
}

impl NativePresentationFrame {
    pub(crate) fn from_descriptor(
        descriptor: &PresentationFrameDescriptor,
        surface_pointer: usize,
        native_receive_monotonic_us: i64,
    ) -> Result<Self, String> {
        let pixel_format = match PresentationPixelFormat::try_from(descriptor.pixel_format) {
            Ok(PresentationPixelFormat::Bgra) => "bgra",
            Ok(PresentationPixelFormat::Nv12) => "nv12",
            Err(error) => return Err(format!("invalid pixel format: {error:?}")),
        };
        let preparation_path = match descriptor.preparation_path() {
            Ok(PresentationPreparationPath::Direct) => "direct",
            Ok(PresentationPreparationPath::NativePixelTransfer) => "native-pixel-transfer",
            Ok(PresentationPreparationPath::CpuUpload) => "cpu-upload",
            Err(error) => return Err(format!("invalid preparation path: {error:?}")),
        };
        let track_id = descriptor
            .track_id()
            .map_err(|error| format!("invalid track id: {error:?}"))?;
        let remaining_render_lead_us = adjusted_remaining_render_lead_us(
            descriptor.render_lead_us,
            descriptor.decode_output_monotonic_us,
            native_receive_monotonic_us,
        );
        let native_bridge_elapsed_us = native_receive_monotonic_us
            .checked_sub(descriptor.decode_output_monotonic_us)
            .filter(|elapsed| *elapsed >= 0)
            .unwrap_or_default();
        Ok(Self {
            protocol_version: u32::from(descriptor.protocol_version),
            platform: "macos".into(),
            format_namespace: "corevideo".into(),
            frame_token: descriptor.frame_token.to_string(),
            track_id: track_id.to_owned(),
            pixel_format: pixel_format.to_owned(),
            source_pixel_format: descriptor.source_pixel_format,
            surface_pixel_format: descriptor.surface_pixel_format,
            preparation_path: preparation_path.to_owned(),
            preparation_duration_us: descriptor.preparation_duration_us,
            width: descriptor.width,
            height: descriptor.height,
            visible_x: descriptor.visible_x,
            visible_y: descriptor.visible_y,
            visible_width: descriptor.visible_width,
            visible_height: descriptor.visible_height,
            rotation_degrees: descriptor.rotation_degrees,
            webrtc_render_deadline_us: descriptor.webrtc_render_deadline_us,
            decode_output_webrtc_clock_us: descriptor.decode_output_webrtc_clock_us,
            render_lead_us: descriptor.render_lead_us,
            decode_output_monotonic_us: descriptor.decode_output_monotonic_us,
            native_receive_monotonic_us,
            native_bridge_elapsed_us,
            remaining_render_lead_us: remaining_render_lead_us.unwrap_or_default(),
            deadline_fallback: remaining_render_lead_us.is_none(),
            render_deadline_epoch_us: descriptor.render_deadline_epoch_us,
            decode_output_epoch_us: descriptor.decode_output_epoch_us,
            presentation_epoch: descriptor.presentation_epoch.to_string(),
            zero_cpu_readback: descriptor.zero_cpu_readback(),
            io_surface: Buffer::from(surface_pointer.to_ne_bytes().to_vec()),
        })
    }
}

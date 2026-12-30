//! Synchronous system H.264 MFT, confined to the decode worker. Accept only actual
//! D3D11 decoder-bound NV12 surfaces; system-memory/software output is a failure.
#![allow(
    unsafe_code,
    reason = "audited MF/D3D11 decoder ownership and bounded buffer access"
)]
use crate::{
    WindowsVideoError,
    gpu::{
        Converter, Gpu, VideoProcessor, enumerate_hardware_adapters, probe_d3d11va_decoder_support,
        probe_d3d11va_supported_codecs, select_decode_adapter_plan,
    },
    presentation::SharedBgra,
    runtime::Runtime,
};
use std::{
    collections::VecDeque,
    ffi::c_void,
    mem::ManuallyDrop,
    os::windows::io::BorrowedHandle,
    time::{Duration, Instant},
};
use tungstn_media::VideoResolution;
use tungstn_media_presentation_protocol::windows_decode::MAX_DECODE_DEVICE_LEN;
use windows::{
    Win32::{
        Foundation::RECT,
        Graphics::{Direct3D11::*, Dxgi::Common::*},
        Media::MediaFoundation::*,
        System::{
            Com::{CLSCTX_INPROC_SERVER, CoCreateInstance},
            Variant::VARIANT,
        },
    },
    core::Interface,
};

pub struct DecodedSurface {
    pub input_id: u64,
    pub texture: SharedBgra,
    pub preparation_us: u32,
}
pub struct WindowsDecoder {
    transform: IMFTransform,
    _manager: IMFDXGIDeviceManager,
    // Drop cached VideoProcessor/Converter BEFORE `gpu` so child D3D11 objects release first.
    converter: Option<(VideoResolution, Converter)>,
    gpu: Gpu,
    pending: VecDeque<(u64, Instant)>,
    bitstream: crate::bitstream::H264,
    output_size: Option<VideoResolution>,
    color: DXGI_COLOR_SPACE_TYPE,
    _runtime: Runtime,
}
impl WindowsDecoder {
    pub fn new() -> Result<Self, WindowsVideoError> {
        let runtime = Runtime::new()?;
        let gpu = Gpu::new()?;
        // CLSID_CMSH264DecoderMFT (wmcodecdsp.h). This is the system transform,
        // whose actual output must pass the decoder-bind check below.
        // SAFETY: initialized COM runtime, system CLSID, owned interface output.
        let transform: IMFTransform =
            unsafe { CoCreateInstance(&CMSH264DecoderMFT, None, CLSCTX_INPROC_SERVER)? };
        let (mut token, mut manager) = (0, None);
        // SAFETY: initialized COM/MF, owned interfaces, exact attribute types.
        unsafe {
            let attrs = transform.GetAttributes()?;
            if attrs.GetUINT32(&MF_SA_D3D11_AWARE)? != 1 {
                return Err(WindowsVideoError::UnsupportedSystem);
            }
            attrs.SetUINT32(&MF_LOW_LATENCY, 1)?;
            let control: ICodecAPI = transform.cast()?;
            control.SetValue(&CODECAPI_AVLowLatencyMode, &VARIANT::from(1_u32))?;
            MFCreateDXGIDeviceManager(&mut token, &mut manager)?;
        }
        let manager = manager.ok_or(WindowsVideoError::UnsupportedSystem)?;
        // SAFETY: owned multithread-protected device and live MF device manager.
        unsafe {
            manager.ResetDevice(&gpu.device, token)?;
            transform.ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, manager.as_raw() as usize)?;
            let input = MFCreateMediaType()?;
            input.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
            input.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264)?;
            // The bitstream validator admits constrained baseline only, which
            // cannot contain B pictures. Preserve SDK associations by picture order:
            // this system MFT recalculates timestamps from in-band HRD timing.
            input.SetUINT32(&MF_MT_VIDEO_NO_FRAME_ORDERING, 1)?;
            input.SetUINT32(&MF_MT_TIMESTAMP_CAN_BE_DTS, 0)?;
            transform.SetInputType(0, &input, 0)?;
        }
        let mut decoder = Self {
            transform,
            _manager: manager,
            converter: None,
            gpu,
            pending: VecDeque::new(),
            bitstream: Default::default(),
            output_size: None,
            color: DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709,
            _runtime: runtime,
        };
        decoder.negotiate()?;
        // SAFETY: configured owned transform; start streaming exactly once.
        unsafe {
            decoder
                .transform
                .ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)?;
            decoder
                .transform
                .ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)?;
        }
        Ok(decoder)
    }
    pub fn adapter_luid(&self) -> &str {
        &self.gpu.luid
    }

    pub fn adapter_description(&self) -> &str {
        self.gpu.description()
    }
    fn negotiate(&mut self) -> Result<(), WindowsVideoError> {
        // SAFETY: bounded type enumeration; attributes are read before committing the type.
        unsafe {
            for index in 0..32 {
                let media = self.transform.GetOutputAvailableType(0, index)?;
                if media.GetGUID(&MF_MT_SUBTYPE)? != MFVideoFormat_NV12 {
                    continue;
                }
                let dimensions = media.GetUINT64(&MF_MT_FRAME_SIZE).unwrap_or(0);
                let (mut width, mut height) = ((dimensions >> 32) as u32, dimensions as u32);
                // Decoder allocations may be macroblock padded (e.g. 360 -> 368).
                // Export the visible aperture, never the padding. Nonzero origins
                // require another conversion route and fall back to the SDK.
                for key in [&MF_MT_MINIMUM_DISPLAY_APERTURE, &MF_MT_GEOMETRIC_APERTURE] {
                    let mut aperture = [0_u8; 16];
                    if media.GetBlob(key, &mut aperture, None).is_ok() {
                        let visible_width =
                            u32::from_le_bytes(aperture[8..12].try_into().expect("four bytes"));
                        let visible_height =
                            u32::from_le_bytes(aperture[12..16].try_into().expect("four bytes"));
                        if aperture[..8] != [0; 8]
                            || visible_width == 0
                            || visible_height == 0
                            || visible_width > width
                            || visible_height > height
                        {
                            return Err(WindowsVideoError::InvalidConfiguration);
                        }
                        width = visible_width;
                        height = visible_height;
                        break;
                    }
                }
                if width > 4096
                    || height > 4096
                    || u64::from(width) * u64::from(height) > 3840 * 2160
                {
                    return Err(WindowsVideoError::Platform(format!(
                        "decoder dimensions exceed budget: {width}x{height}"
                    )));
                }
                self.output_size = VideoResolution::new(width, height).ok();
                self.converter = None;
                let transfer = media.GetUINT32(&MF_MT_TRANSFER_FUNCTION).unwrap_or(0);
                let primaries = media.GetUINT32(&MF_MT_VIDEO_PRIMARIES).unwrap_or(0);
                if !matches!(transfer, 0 | 4 | 5 | 7) || !matches!(primaries, 0 | 2 | 4 | 5) {
                    return Err(WindowsVideoError::UnsupportedHdr);
                }
                let matrix = media
                    .GetUINT32(&MF_MT_YUV_MATRIX)
                    .unwrap_or(if height >= 720 { 1 } else { 2 });
                let full = media.GetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE).unwrap_or(2) == 1;
                self.color = match (matrix, full) {
                    (1, false) => DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709,
                    (1, true) => DXGI_COLOR_SPACE_YCBCR_FULL_G22_LEFT_P709,
                    (2, false) => DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P601,
                    (2, true) => DXGI_COLOR_SPACE_YCBCR_FULL_G22_LEFT_P601,
                    _ => return Err(WindowsVideoError::UnsupportedHdr),
                };
                self.transform.SetOutputType(0, &media, 0)?;
                let controls: ICodecAPI = self.transform.cast()?;
                controls.SetValue(&CODECAPI_AVLowLatencyMode, &VARIANT::from(1_u32))?;
                return Ok(());
            }
        }
        Err(WindowsVideoError::UnsupportedSystem)
    }
    /// One assembled/decrypted Annex-B access unit. The caller's queue and this
    /// decoder's retained timestamp map are both bounded independently.
    pub fn decode(
        &mut self,
        bytes: &[u8],
        input_id: u64,
        export: bool,
    ) -> Result<Vec<DecodedSurface>, WindowsVideoError> {
        if bytes.is_empty()
            || bytes.len() > 8 * 1024 * 1024
            || self.pending.len() >= 16
            || self
                .pending
                .iter()
                .any(|(_, since)| since.elapsed() > Duration::from_secs(2))
        {
            return Err(WindowsVideoError::InvalidConfiguration);
        }
        let timestamp = i64::try_from(input_id)
            .ok()
            .and_then(|v| v.checked_mul(10_000))
            .filter(|v| *v > 0)
            .ok_or(WindowsVideoError::InvalidConfiguration)?;
        let (bytes, _) = self.bitstream.normalize(bytes)?;
        if self.pending.iter().any(|(id, _)| *id == input_id) {
            return Err(WindowsVideoError::InvalidConfiguration);
        }
        let mut output = self.receive(export)?;
        // SAFETY: exact buffer size, paired lock/unlock, sample owns the buffer.
        unsafe {
            let buffer = MFCreateMemoryBuffer(bytes.len() as u32 + 6)?;
            let mut pointer = std::ptr::null_mut();
            buffer.Lock(&mut pointer, None, None)?;
            if pointer.is_null() {
                let _ = buffer.Unlock();
                return Err(WindowsVideoError::InvalidConfiguration);
            }
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), pointer, bytes.len());
            // Explicit end-of-access-unit boundary. The MFT otherwise waits for
            // a following NAL and can strand a quiet source's final delta frame.
            std::ptr::copy_nonoverlapping(
                [0, 0, 0, 1, 9, 0xf0].as_ptr(),
                pointer.add(bytes.len()),
                6,
            );
            buffer.Unlock()?;
            buffer.SetCurrentLength(bytes.len() as u32 + 6)?;
            let sample = MFCreateSample()?;
            sample.AddBuffer(&buffer)?;
            sample.SetSampleTime(timestamp)?;
            sample.SetSampleDuration(333_333)?;
            self.transform.ProcessInput(0, &sample, 0)?;
        }
        self.pending.push_back((input_id, Instant::now()));
        output.extend(self.receive(export)?);
        if !self.pending.is_empty() {
            return Err(WindowsVideoError::Platform(
                "decoder buffered a non-reordering access unit".into(),
            ));
        }
        Ok(output)
    }
    fn receive(&mut self, export: bool) -> Result<Vec<DecodedSurface>, WindowsVideoError> {
        let mut frames = Vec::new();
        for _ in 0..32 {
            let mut record = MFT_OUTPUT_DATA_BUFFER::default();
            let mut status = 0;
            // SAFETY: decoder provides its native sample; take both COM output fields on all paths.
            let result = unsafe {
                self.transform
                    .ProcessOutput(0, std::slice::from_mut(&mut record), &mut status)
            };
            // SAFETY: this record uniquely owns the returned sample reference.
            let sample = unsafe { ManuallyDrop::take(&mut record.pSample) };
            // SAFETY: release the optional event collection on success and failure.
            unsafe {
                ManuallyDrop::drop(&mut record.pEvents);
            }
            match result {
                Err(error) if error.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => return Ok(frames),
                Err(error) if error.code() == MF_E_TRANSFORM_STREAM_CHANGE => {
                    self.negotiate()?;
                    continue;
                }
                other => other?,
            }
            let sample = sample.ok_or(WindowsVideoError::UnsupportedSystem)?;
            let started = Instant::now();
            // SAFETY: owned sample; GetResource returns one owned interface ref even for array textures.
            unsafe {
                let (input_id, _) = self.pending.pop_front().ok_or_else(|| {
                    WindowsVideoError::Platform("decoder produced an unassociated picture".into())
                })?;
                let buffer: IMFDXGIBuffer = sample.GetBufferByIndex(0)?.cast()?;
                let mut raw = std::ptr::null_mut();
                buffer.GetResource(&ID3D11Texture2D::IID, &mut raw)?;
                let texture = ID3D11Texture2D::from_raw(raw);
                let slice = buffer.GetSubresourceIndex()?;
                let mut desc = D3D11_TEXTURE2D_DESC::default();
                texture.GetDesc(&mut desc);
                if desc.Format != DXGI_FORMAT_NV12
                    || desc.BindFlags & D3D11_BIND_DECODER.0 as u32 == 0
                    || desc.MipLevels != 1
                    || slice >= desc.ArraySize
                {
                    return Err(WindowsVideoError::Platform(
                        "decoder did not produce a hardware NV12 decoder surface".into(),
                    ));
                }
                let size = self.output_size.ok_or_else(|| {
                    WindowsVideoError::Platform("decoder has no output dimensions".into())
                })?;
                if size.width() > desc.Width || size.height() > desc.Height {
                    return Err(WindowsVideoError::Platform(format!(
                        "decoder dimensions {}x{} exceed texture {}x{}",
                        size.width(),
                        size.height(),
                        desc.Width,
                        desc.Height
                    )));
                }
                // Drop excess decoded presentation work without dropping compressed references.
                if !export || frames.len() >= 3 {
                    continue;
                }
                let output = SharedBgra::allocate(&self.gpu, size)?;
                let needs_converter = self
                    .converter
                    .as_ref()
                    .is_none_or(|(cached_size, _)| *cached_size != size);
                if needs_converter {
                    self.converter = None;
                    self.converter = Some((size, Converter::new(&self.gpu, size, size)?));
                }
                let Some((_, converter)) = self.converter.as_ref() else {
                    return Err(WindowsVideoError::EncoderUnavailable);
                };
                converter.blit(
                    &self.gpu,
                    &texture,
                    slice,
                    &output.texture,
                    self.color,
                    DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
                )?;
                // blit waits for GPU completion before the decoder sample/reference surface is released.
                frames.push(DecodedSurface {
                    input_id,
                    texture: output,
                    preparation_us: started.elapsed().as_micros().min(u128::from(u32::MAX)) as u32,
                });
            }
        }
        Err(WindowsVideoError::InvalidConfiguration)
    }
}
impl Drop for WindowsDecoder {
    fn drop(&mut self) {
        // SAFETY: worker owns all decoder calls and lifetime. Flush only during final teardown.
        unsafe {
            let _ = self.transform.ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
        }
    }
}

/// Permission-free, real encode/decode probe. Successful device creation alone
/// is not qualification: each input must produce a hardware decoder-bound surface.
pub fn probe_decoder() -> Result<Vec<DecodedSurface>, WindowsVideoError> {
    let units = crate::capabilities::probe_access_units()?;
    let mut decoder = WindowsDecoder::new()?;
    let mut output = Vec::new();
    for (index, unit) in units.iter().enumerate() {
        let mut frames = decoder.decode(unit.payload(), index as u64 + 1, true)?;
        for _ in 0..100 {
            if !frames.is_empty() {
                break;
            }
            std::thread::sleep(Duration::from_millis(2));
            frames.extend(decoder.receive(true)?);
        }
        if frames.len() != 1 || frames[0].input_id != index as u64 + 1 {
            return Err(WindowsVideoError::Platform(format!(
                "quiet input {} produced associations {:?}",
                index + 1,
                frames.iter().map(|v| v.input_id).collect::<Vec<_>>()
            )));
        }
        output.extend(frames);
    }
    Ok(output)
}

/// Maps H.273 / FFmpeg `AVColorSpace` matrix coefficients + full-range flag to the matching SDR
/// DXGI YCbCr color space. Rejects BT.2020/non-SDR matrices so HDR streams fail closed instead of
/// presenting corrupted colors.
fn map_h273_nv12_color_space(
    matrix: u32,
    full_range: bool,
    height: u32,
) -> Result<DXGI_COLOR_SPACE_TYPE, WindowsVideoError> {
    let use_bt709 = match matrix {
        // AVCOL_SPC_BT709
        1 => true,
        // AVCOL_SPC_BT470BG | AVCOL_SPC_SMPTE170M (BT.601)
        5 | 6 => false,
        // AVCOL_SPC_RGB (0) or AVCOL_SPC_UNSPECIFIED (2): fall back by resolution convention.
        0 | 2 => height >= 720,
        _ => return Err(WindowsVideoError::UnsupportedHdr),
    };
    Ok(match (use_bt709, full_range) {
        (true, false) => DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709,
        (true, true) => DXGI_COLOR_SPACE_YCBCR_FULL_G22_LEFT_P709,
        (false, false) => DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P601,
        (false, true) => DXGI_COLOR_SPACE_YCBCR_FULL_G22_LEFT_P601,
    })
}

/// Completed BGRA frame ready for presentation IPC after all producer GPU writes have retired.
pub struct ExportedFrame {
    pub input_id: u64,
    pub rtp_timestamp: u32,
    pub texture: SharedBgra,
    pub preparation_us: u32,
    pub cpu_upload: bool,
}

/// Copies the visible `width x height` NV12 region (`height` Y rows followed by `height / 2`
/// interleaved UV rows) from a mapped staging texture of padded height `src_height >= height`
/// (where UV starts at row `src_height`) into a tightly-height-matched `width x height` NV12
/// destination staging texture (where UV starts at row `height`).
///
/// # Safety
/// `src` must be readable for at least `(src_height + height / 2 - 1) * src_pitch + width` bytes
/// and `dst` must be writable for at least `(height + height / 2 - 1) * dst_pitch + width` bytes,
/// and the two regions must not overlap.
unsafe fn copy_nv12_staging_bytes(
    src: *const u8,
    src_pitch: usize,
    src_height: u32,
    dst: *mut u8,
    dst_pitch: usize,
    width: u32,
    height: u32,
) -> Result<(), WindowsVideoError> {
    if width < 2
        || height < 2
        || !width.is_multiple_of(2)
        || !height.is_multiple_of(2)
        || src_height < height
        || !src_height.is_multiple_of(2)
    {
        return Err(WindowsVideoError::InvalidConfiguration);
    }
    let w = width as usize;
    let h = height as usize;
    let uv_rows = h / 2;
    let src_uv_row = src_height as usize;
    let src_last_row = src_uv_row
        .checked_add(uv_rows)
        .and_then(|rows| rows.checked_sub(1))
        .ok_or(WindowsVideoError::InvalidConfiguration)?;
    let dst_last_row = h
        .checked_add(uv_rows)
        .and_then(|rows| rows.checked_sub(1))
        .ok_or(WindowsVideoError::InvalidConfiguration)?;
    if src.is_null() || dst.is_null() || src_pitch < w || dst_pitch < w {
        return Err(WindowsVideoError::InvalidConfiguration);
    }
    let src_span = src_last_row
        .checked_mul(src_pitch)
        .and_then(|off| off.checked_add(w))
        .filter(|&end| end <= isize::MAX as usize)
        .ok_or(WindowsVideoError::InvalidConfiguration)?;
    let dst_span = dst_last_row
        .checked_mul(dst_pitch)
        .and_then(|off| off.checked_add(w))
        .filter(|&end| end <= isize::MAX as usize)
        .ok_or(WindowsVideoError::InvalidConfiguration)?;
    if src_pitch == dst_pitch {
        if src_height == height {
            debug_assert_eq!(src_span, dst_span);
            // SAFETY: caller guarantees `src` and `dst` are non-overlapping and valid for
            // `src_span` bytes (Y rows `0..h` and UV rows `h..h + h/2`).
            unsafe {
                std::ptr::copy_nonoverlapping(src, dst, src_span);
            }
        } else {
            let y_span = (h - 1) * src_pitch + w;
            let uv_span = (uv_rows - 1) * src_pitch + w;
            // SAFETY: Y and UV spans are strictly within validated `src_span`/`dst_span`.
            unsafe {
                std::ptr::copy_nonoverlapping(src, dst, y_span);
                std::ptr::copy_nonoverlapping(
                    src.add(src_uv_row * src_pitch),
                    dst.add(h * dst_pitch),
                    uv_span,
                );
            }
        }
    } else {
        for row in 0..h {
            // SAFETY: each Y row offset is strictly within validated `src_span`/`dst_span`.
            unsafe {
                std::ptr::copy_nonoverlapping(
                    src.add(row * src_pitch),
                    dst.add(row * dst_pitch),
                    w,
                );
            }
        }
        for row in 0..uv_rows {
            // SAFETY: each UV row offset is strictly within validated `src_span`/`dst_span`.
            unsafe {
                std::ptr::copy_nonoverlapping(
                    src.add((src_uv_row + row) * src_pitch),
                    dst.add((h + row) * dst_pitch),
                    w,
                );
            }
        }
    }
    Ok(())
}

struct StagingMapGuard<'a> {
    gpu: &'a Gpu,
    texture: &'a ID3D11Texture2D,
}

impl Drop for StagingMapGuard<'_> {
    fn drop(&mut self) {
        // SAFETY: created immediately after a successful `Map` on subresource 0 of `self.texture`
        // on `self.gpu`'s serialized immediate context; guarantees `Unmap` on every return path.
        unsafe {
            self.gpu.context.Unmap(self.texture, 0);
        }
    }
}

/// In-flight `decode_gpu` D3D11VA NV12 -> `decode_staging` DMA copy overlapping with the
/// next frame's hardware NVDEC decode and the previous frame's `present_gpu` color conversion.
struct PendingDecode {
    slot: usize,
    fence_target: u64,
    width: u32,
    height: u32,
    src_height: u32,
    input_color: DXGI_COLOR_SPACE_TYPE,
    input_id: u64,
    rtp_timestamp: u32,
    started: Instant,
}

/// In-flight `present_gpu` NV12 -> `SharedBgra` blit overlapping with the next frame's
/// `decode_gpu` hardware decode + PCIe transfer + CPU staging copy.
///
/// Field order drops `_output_view` before `texture`.
struct PendingPresent {
    _output_view: ID3D11VideoProcessorOutputView,
    texture: SharedBgra,
    fence_target: u64,
    input_id: u64,
    rtp_timestamp: u32,
    started: Instant,
}

/// Cached cross-adapter NV12 staging bridge for Tier 1B Optimus decoding.
///
/// Uses dual 2-slot ping-pong staging buffers (`decode_staging[2]` and `present_staging[2]`) so
/// three stages overlap concurrently across the two GPUs and CPU:
/// 1. `decode_gpu` NVDEC hardware decode + async `CopySubresourceRegion` into `decode_staging[d]`,
/// 2. CPU memcpy from completed `decode_staging[1 - d]` into idle `present_staging[p]`,
/// 3. `present_gpu` `CopyResource` + `VideoProcessorBlt` from `present_staging[1 - p]` into a
///    recycled `SharedBgra`.
///
/// Field order ensures child `present_vp` drops before `present_nv12` and staging textures.
struct CrossAdapterBridge {
    input_size: VideoResolution,
    output_size: VideoResolution,
    present_vp: VideoProcessor,
    present_nv12: ID3D11Texture2D,
    present_staging: [ID3D11Texture2D; 2],
    decode_staging: [ID3D11Texture2D; 2],
    decode_slot: usize,
    present_slot: usize,
}

impl CrossAdapterBridge {
    fn new(
        decode_gpu: &Gpu,
        present_gpu: &Gpu,
        input_size: VideoResolution,
        output_size: VideoResolution,
    ) -> Result<Self, WindowsVideoError> {
        let create_nv12 = |gpu: &Gpu,
                           size: VideoResolution,
                           usage: D3D11_USAGE,
                           cpu_access: u32|
         -> Result<ID3D11Texture2D, WindowsVideoError> {
            let desc = D3D11_TEXTURE2D_DESC {
                Width: size.width(),
                Height: size.height(),
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_NV12,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: usage,
                BindFlags: 0,
                CPUAccessFlags: cpu_access,
                MiscFlags: 0,
            };
            let mut tex = None;
            // SAFETY: valid NV12 texture descriptor with even validated dimensions on `gpu.device`.
            unsafe {
                gpu.device.CreateTexture2D(&desc, None, Some(&mut tex))?;
            }
            tex.ok_or(WindowsVideoError::EncoderUnavailable)
        };

        let decode_staging_0 = create_nv12(
            decode_gpu,
            input_size,
            D3D11_USAGE_STAGING,
            D3D11_CPU_ACCESS_READ.0 as u32,
        )?;
        let decode_staging_1 = create_nv12(
            decode_gpu,
            input_size,
            D3D11_USAGE_STAGING,
            D3D11_CPU_ACCESS_READ.0 as u32,
        )?;
        let present_staging_0 = create_nv12(
            present_gpu,
            output_size,
            D3D11_USAGE_STAGING,
            D3D11_CPU_ACCESS_WRITE.0 as u32,
        )?;
        let present_staging_1 = create_nv12(
            present_gpu,
            output_size,
            D3D11_USAGE_STAGING,
            D3D11_CPU_ACCESS_WRITE.0 as u32,
        )?;
        let present_nv12 = create_nv12(present_gpu, output_size, D3D11_USAGE_DEFAULT, 0)?;
        let present_vp = VideoProcessor::new(present_gpu, output_size, output_size)?;
        Ok(Self {
            input_size,
            output_size,
            present_vp,
            present_nv12,
            present_staging: [present_staging_0, present_staging_1],
            decode_staging: [decode_staging_0, decode_staging_1],
            decode_slot: 0,
            present_slot: 0,
        })
    }
}

/// D3D11VA hardware decode context owning the decode adapter (and, on Optimus dual-adapter
/// topologies where the decode adapter differs from Electron's presentation adapter, the
/// presentation adapter and staging bridge).
///
/// Field declaration order is load-bearing: in-flight views, recycled textures, and cached video
/// processors drop BEFORE `present_gpu` and `decode_gpu`, which drop BEFORE `_runtime`.
pub struct WindowsD3D11DecodeContext {
    pending_present: Option<PendingPresent>,
    pending_decode: Option<PendingDecode>,
    recycled_surfaces: Vec<SharedBgra>,
    tier0_vp: Option<(VideoResolution, VideoResolution, VideoProcessor)>,
    cross_adapter: Option<CrossAdapterBridge>,
    present_gpu: Option<Gpu>,
    decode_gpu: Gpu,
    _runtime: Runtime,
}

impl Drop for WindowsD3D11DecodeContext {
    fn drop(&mut self) {
        self.wait_idle();
    }
}

impl WindowsD3D11DecodeContext {
    /// Selects the optimal D3D11VA decode adapter and presentation adapter for `codec`
    /// (`"av1" | "h264" | "hevc" | "vp9"`), preferring same-adapter zero-copy on
    /// `target_gpu_device` and falling back to an Optimus cross-adapter bridge when another
    /// hardware GPU supports `codec`.
    pub fn new(codec: &str, target_gpu_device: Option<&str>) -> Result<Self, WindowsVideoError> {
        let runtime = Runtime::new()?;
        if !matches!(codec, "av1" | "h264" | "hevc" | "vp9") {
            return Err(WindowsVideoError::InvalidConfiguration);
        }
        let adapters = enumerate_hardware_adapters()?;
        let plan = select_decode_adapter_plan(&adapters, target_gpu_device, |luid| {
            probe_d3d11va_decoder_support(luid, codec).unwrap_or(false)
        })
        .ok_or(WindowsVideoError::UnsupportedSystem)?;
        let decode_gpu = Gpu::new_for_luid(plan.decode_luid)?;
        let present_gpu = if plan.is_cross_adapter() {
            Some(Gpu::new_for_luid(plan.present_luid)?)
        } else {
            None
        };
        Ok(Self {
            pending_present: None,
            pending_decode: None,
            recycled_surfaces: Vec::new(),
            tier0_vp: None,
            cross_adapter: None,
            present_gpu,
            decode_gpu,
            _runtime: runtime,
        })
    }

    /// Waits for every in-flight GPU fence (`decode_gpu` staging copy and `present_gpu` blit)
    /// and discards pending stage metadata so external D3D11VA decode surfaces and D3D11
    /// contexts can be safely dropped without in-flight GPU references.
    pub fn wait_idle(&mut self) {
        if let Some(pending) = self.pending_decode.take() {
            let _ = self.decode_gpu.wait_fence(pending.fence_target);
        }
        if let (Some(pending), Some(present_gpu)) =
            (self.pending_present.take(), self.present_gpu.as_ref())
        {
            let _ = present_gpu.wait_fence(pending.fence_target);
        }
    }

    /// Returns a released `SharedBgra` allocation to the bounded local free list after the
    /// consumer has explicitly acknowledged release (`Operation::Release`, i.e. Electron's
    /// `allReferencesReleased` has fired and no external NT handles remain).
    ///
    /// Reusing released allocations avoids WDDM's per-frame 33 MiB page allocation + GPU
    /// zero-initialization tax at 4K60 while preserving strict immutability during every lease.
    pub fn recycle_surface(&mut self, surface: SharedBgra) {
        const MAX_RECYCLED_SURFACES: usize = 4;
        if surface.adapter_luid == self.present_adapter_luid()
            && self.recycled_surfaces.len() < MAX_RECYCLED_SURFACES
        {
            self.recycled_surfaces.push(surface);
        }
    }

    fn acquire_shared_bgra(
        recycled: &mut Vec<SharedBgra>,
        gpu: &Gpu,
        output_size: VideoResolution,
    ) -> Result<SharedBgra, WindowsVideoError> {
        recycled.retain(|surface| surface.resolution == output_size);
        if let Some(surface) = recycled.pop() {
            return Ok(surface);
        }
        SharedBgra::allocate(gpu, output_size)
    }

    /// Returns the raw `ID3D11Device*` pointer on the decode adapter so FFmpeg's
    /// `AVD3D11VADeviceContext` can `AddRef` and bind directly to this exact device.
    pub fn decode_device_raw(&self) -> *mut c_void {
        self.decode_gpu.device.as_raw()
    }

    /// Hexadecimal LUID string of the hardware decode adapter.
    pub fn decode_adapter_luid(&self) -> &str {
        &self.decode_gpu.luid
    }

    /// Human-readable DXGI adapter description of the hardware decode adapter.
    pub fn decode_adapter_description(&self) -> &str {
        self.decode_gpu.description()
    }

    /// Hexadecimal LUID string of the presentation adapter on which exported `SharedBgra`
    /// textures are allocated.
    pub fn present_adapter_luid(&self) -> &str {
        self.present_gpu
            .as_ref()
            .map_or(&self.decode_gpu.luid, |gpu| &gpu.luid)
    }

    /// Human-readable DXGI adapter description of the presentation adapter on which exported
    /// `SharedBgra` textures are allocated.
    pub fn present_adapter_description(&self) -> &str {
        self.present_gpu
            .as_ref()
            .map_or(self.decode_gpu.description(), Gpu::description)
    }

    /// Bounded printable ASCII summary of the active decode (and, on Optimus cross-adapter
    /// topologies, presentation) GPU(s) and LUID(s) for diagnostics telemetry.
    pub fn device_summary(&self) -> String {
        format_device_summary(
            self.decode_adapter_description(),
            self.decode_adapter_luid(),
            self.present_gpu
                .as_ref()
                .map(|gpu| (gpu.description(), gpu.luid.as_str())),
        )
    }

    /// Returns `true` when decoded surfaces cross from a separate hardware decode GPU onto
    /// Electron's presentation GPU via the Tier 1B NV12 staging bridge.
    pub fn is_cross_adapter(&self) -> bool {
        self.present_gpu.is_some()
    }

    /// Win32 manual-reset events signaled when any in-flight `decode_gpu` staging copy or
    /// `present_gpu` blit retires.
    pub fn pending_events(&self) -> Vec<BorrowedHandle<'_>> {
        let mut events = Vec::with_capacity(2);
        if let Some(pending) = self.pending_present.as_ref()
            && let Some(present_gpu) = self.present_gpu.as_ref()
            && let Some(event) = present_gpu.fence_event(pending.fence_target)
        {
            events.push(event);
        }
        if let Some(pending) = self.pending_decode.as_ref()
            && let Some(event) = self.decode_gpu.fence_event(pending.fence_target)
        {
            events.push(event);
        }
        events
    }

    /// Non-blockingly harvests the in-flight `present_gpu` blit if its GPU fence has retired.
    fn poll_pending_present(&mut self) -> Result<Option<ExportedFrame>, WindowsVideoError> {
        let Some(present_gpu) = self.present_gpu.as_ref() else {
            return Ok(None);
        };
        let is_done = self
            .pending_present
            .as_ref()
            .is_some_and(|pending| present_gpu.is_fence_complete(pending.fence_target));
        if !is_done {
            return Ok(None);
        }
        let pending = self.pending_present.take().expect("checked pending");
        Ok(Some(ExportedFrame {
            input_id: pending.input_id,
            rtp_timestamp: pending.rtp_timestamp,
            texture: pending.texture,
            preparation_us: pending
                .started
                .elapsed()
                .as_micros()
                .min(u128::from(u32::MAX)) as u32,
            cpu_upload: true,
        }))
    }

    /// Blocks until the in-flight `present_gpu` blit retires (bounded to 250 ms) and returns it.
    fn flush_pending_present(&mut self) -> Result<Option<ExportedFrame>, WindowsVideoError> {
        let Some(pending) = self.pending_present.take() else {
            return Ok(None);
        };
        if let Some(present_gpu) = self.present_gpu.as_ref() {
            present_gpu.wait_fence(pending.fence_target)?;
        }
        Ok(Some(ExportedFrame {
            input_id: pending.input_id,
            rtp_timestamp: pending.rtp_timestamp,
            texture: pending.texture,
            preparation_us: pending
                .started
                .elapsed()
                .as_micros()
                .min(u128::from(u32::MAX)) as u32,
            cpu_upload: true,
        }))
    }

    /// Advances a completed (or waitable) `PendingDecode` through CPU NV12 staging copy into an
    /// asynchronous `present_gpu` `VideoProcessorBlt`, appending any retired previous frame to
    /// `ready`.
    fn advance_decode_to_present(
        &mut self,
        pending: PendingDecode,
        ready: &mut Vec<ExportedFrame>,
    ) -> Result<(), WindowsVideoError> {
        let output_size = VideoResolution::new(pending.width, pending.height)
            .map_err(|_| WindowsVideoError::InvalidConfiguration)?;

        // Wait for `decode_gpu`'s staging DMA copy to finish (often already complete by now),
        // then copy visible NV12 bytes from `decode_staging[pending.slot]` into the idle
        // `present_staging[present_slot]` while `present_gpu` finishes frame N-1.
        let present_slot = {
            let present_gpu = self
                .present_gpu
                .as_ref()
                .ok_or(WindowsVideoError::EncoderUnavailable)?;
            let bridge = self
                .cross_adapter
                .as_ref()
                .ok_or(WindowsVideoError::EncoderUnavailable)?;
            let present_slot = bridge.present_slot;

            self.decode_gpu.wait_fence(pending.fence_target)?;

            let src_staging = &bridge.decode_staging[pending.slot];
            let mut src_mapped = D3D11_MAPPED_SUBRESOURCE::default();
            // SAFETY: `src_staging` copy retired via `decode_gpu.wait_fence` above.
            unsafe {
                self.decode_gpu.context.Map(
                    src_staging,
                    0,
                    D3D11_MAP_READ,
                    0,
                    Some(&mut src_mapped),
                )?;
            }
            let _src_guard = StagingMapGuard {
                gpu: &self.decode_gpu,
                texture: src_staging,
            };

            let dst_staging = &bridge.present_staging[present_slot];
            let mut dst_mapped = D3D11_MAPPED_SUBRESOURCE::default();
            // SAFETY: `dst_staging` is the idle ping-pong slot (last used on frame N-2, which
            // retired before frame N-1 was submitted).
            unsafe {
                present_gpu.context.Map(
                    dst_staging,
                    0,
                    D3D11_MAP_WRITE,
                    0,
                    Some(&mut dst_mapped),
                )?;
            }
            let _dst_guard = StagingMapGuard {
                gpu: present_gpu,
                texture: dst_staging,
            };

            // SAFETY: `src_mapped` (`desc.Width x src_height` NV12) and `dst_mapped`
            // (`width x height` NV12) are distinct mapped staging textures on separate D3D11
            // devices, valid until guards drop at end of block.
            unsafe {
                copy_nv12_staging_bytes(
                    src_mapped.pData.cast::<u8>(),
                    src_mapped.RowPitch as usize,
                    pending.src_height,
                    dst_mapped.pData.cast::<u8>(),
                    dst_mapped.RowPitch as usize,
                    pending.width,
                    pending.height,
                )?;
            }
            present_slot
        };

        // Retire any previous in-flight `present_gpu` blit before reusing `present_nv12`.
        if let Some(prev) = self.flush_pending_present()? {
            ready.push(prev);
        }

        // Submit this frame's `present_gpu` CopyResource + VideoProcessorBlt asynchronously under
        // a D3D11.4 fence so it overlaps with the next frame's decode + staging DMA.
        let present_gpu = self
            .present_gpu
            .as_ref()
            .ok_or(WindowsVideoError::EncoderUnavailable)?;
        let bridge = self
            .cross_adapter
            .as_mut()
            .ok_or(WindowsVideoError::EncoderUnavailable)?;
        // SAFETY: `present_staging[present_slot]` is unmapped and matches `present_nv12`.
        unsafe {
            present_gpu
                .context
                .CopyResource(&bridge.present_nv12, &bridge.present_staging[present_slot]);
        }
        let output =
            Self::acquire_shared_bgra(&mut self.recycled_surfaces, present_gpu, output_size)?;
        let output_view = bridge.present_vp.create_output_view(&output.texture)?;
        bridge.present_vp.submit_blit(
            &bridge.present_nv12,
            0,
            &output_view,
            (pending.input_color, DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709),
        )?;
        if let Some(fence_target) = present_gpu.begin_fence()? {
            bridge.present_slot = 1 - present_slot;
            self.pending_present = Some(PendingPresent {
                _output_view: output_view,
                texture: output,
                fence_target,
                input_id: pending.input_id,
                rtp_timestamp: pending.rtp_timestamp,
                started: pending.started,
            });
        } else {
            present_gpu.wait()?;
            drop(output_view);
            ready.push(ExportedFrame {
                input_id: pending.input_id,
                rtp_timestamp: pending.rtp_timestamp,
                texture: output,
                preparation_us: pending
                    .started
                    .elapsed()
                    .as_micros()
                    .min(u128::from(u32::MAX)) as u32,
                cpu_upload: true,
            });
        }
        Ok(())
    }

    /// Non-blockingly advances completed pipeline stages: harvests any completed `present_gpu`
    /// blit and, if the in-flight `decode_gpu` staging copy has retired, advances it onto
    /// `present_gpu`.
    ///
    /// Returns `(ready_frames, retired_decode_surface)`. When `retired_decode_surface` is `true`,
    /// the caller may drop its retained FFmpeg `AVFrame` for the previously staged decode surface.
    pub fn poll_staged(&mut self) -> Result<(Vec<ExportedFrame>, bool), WindowsVideoError> {
        let mut ready = Vec::with_capacity(2);
        let mut retired_decode = false;
        if let Some(frame) = self.poll_pending_present()? {
            ready.push(frame);
        }
        if self
            .pending_decode
            .as_ref()
            .is_some_and(|pending| self.decode_gpu.is_fence_complete(pending.fence_target))
        {
            let pending = self.pending_decode.take().expect("checked pending_decode");
            retired_decode = true;
            self.advance_decode_to_present(pending, &mut ready)?;
        }
        Ok((ready, retired_decode))
    }

    /// Synchronously drains all in-flight pipeline stages (`pending_decode` and `pending_present`)
    /// in presentation order and returns every completed frame.
    pub fn flush_all(&mut self) -> Result<Vec<ExportedFrame>, WindowsVideoError> {
        let mut ready = Vec::with_capacity(2);
        if let Some(pending) = self.pending_decode.take() {
            self.advance_decode_to_present(pending, &mut ready)?;
        }
        if let Some(frame) = self.flush_pending_present()? {
            ready.push(frame);
        }
        Ok(ready)
    }

    /// Synchronously exports an FFmpeg D3D11VA NV12 `ID3D11Texture2D` array slice into an
    /// immutable `SharedBgra` NT texture on the presentation adapter.
    ///
    /// # Safety
    /// `texture_raw` must be a live, non-null `ID3D11Texture2D*` belonging to
    /// [`Self::decode_device_raw`] that remains valid for the entire duration of this call.
    pub unsafe fn export_nv12_surface(
        &mut self,
        texture_raw: *mut c_void,
        slice: u32,
        width: u32,
        height: u32,
        matrix: u32,
        full_range: bool,
    ) -> Result<(SharedBgra, bool), WindowsVideoError> {
        // SAFETY: caller upholds `texture_raw` validity contract; `flush_all` retires the staged
        // copy before returning so `texture_raw` is no longer referenced when this call returns.
        let (mut ready, _retain) = unsafe {
            self.export_nv12_surface_staged(
                texture_raw,
                slice,
                width,
                height,
                matrix,
                full_range,
                0,
                0,
                Instant::now(),
            )?
        };
        ready.extend(self.flush_all()?);
        let frame = ready.pop().ok_or(WindowsVideoError::EncoderUnavailable)?;
        Ok((frame.texture, frame.cpu_upload))
    }

    /// 3-stage pipelined Tier 1B / synchronous Tier 0 D3D11VA NV12 export.
    ///
    /// On Tier 0 (same-adapter), converts synchronously and returns `(vec![frame], false)`.
    /// On Tier 1B (Optimus cross-adapter), immediately queues `texture_raw`'s GPU staging copy on
    /// `decode_gpu` into `decode_staging[decode_slot]` under an async D3D11.4 fence so NVDEC +
    /// PCIe DMA overlap with the previous frame's CPU copy and `present_gpu` color conversion,
    /// then advances the previous staged decode frame onto `present_gpu`.
    ///
    /// Returns `(ready_frames, retain_decode_surface)`. Whenever `retain_decode_surface` is
    /// `true`, the caller MUST keep `texture_raw`'s owning `AVFrame` alive until the next
    /// `export_nv12_surface_staged` call, `poll_staged` returning `retired_decode == true`,
    /// `flush_all`, or `wait_idle`.
    ///
    /// # Safety
    /// `texture_raw` must be a live, non-null `ID3D11Texture2D*` belonging to
    /// [`Self::decode_device_raw`] that remains valid until the staged `decode_gpu` copy retires.
    #[allow(
        clippy::too_many_arguments,
        reason = "synchronous FFI surface export carrying decoded metadata and start timestamp"
    )]
    pub unsafe fn export_nv12_surface_staged(
        &mut self,
        texture_raw: *mut c_void,
        slice: u32,
        width: u32,
        height: u32,
        matrix: u32,
        full_range: bool,
        input_id: u64,
        rtp_timestamp: u32,
        started: Instant,
    ) -> Result<(Vec<ExportedFrame>, bool), WindowsVideoError> {
        if texture_raw.is_null()
            || width == 0
            || height == 0
            || width > 4096
            || height > 4096
            || u64::from(width) * u64::from(height) > 3840 * 2160
            || !width.is_multiple_of(2)
            || !height.is_multiple_of(2)
        {
            return Err(WindowsVideoError::InvalidConfiguration);
        }
        let output_size = VideoResolution::new(width, height)
            .map_err(|_| WindowsVideoError::InvalidConfiguration)?;
        // SAFETY: caller guarantees `texture_raw` is a live `ID3D11Texture2D*` for this call;
        // `from_raw_borrowed` creates a non-owning reference and never decrements the refcount.
        let texture = unsafe { ID3D11Texture2D::from_raw_borrowed(&texture_raw) }
            .ok_or(WindowsVideoError::InvalidConfiguration)?;
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        // SAFETY: borrowed live `ID3D11Texture2D`; `GetDesc` copies scalar metadata only.
        unsafe {
            texture.GetDesc(&mut desc);
        }
        if desc.Format != DXGI_FORMAT_NV12
            || desc.MipLevels != 1
            || slice >= desc.ArraySize
            || width > desc.Width
            || height > desc.Height
        {
            return Err(WindowsVideoError::Platform(
                "D3D11VA surface did not match expected NV12 array texture layout".into(),
            ));
        }
        let input_size = VideoResolution::new(desc.Width, desc.Height)
            .map_err(|_| WindowsVideoError::InvalidConfiguration)?;
        let input_color = map_h273_nv12_color_space(matrix, full_range, height)?;

        if self.present_gpu.is_some() {
            // Tier 1B: Optimus cross-adapter 3-stage ping-pong NV12 pipeline.
            let mut ready = Vec::with_capacity(2);
            let needs_bridge = self.cross_adapter.as_ref().is_none_or(|bridge| {
                bridge.input_size != input_size || bridge.output_size != output_size
            });
            if needs_bridge {
                ready.extend(self.flush_all()?);
                self.cross_adapter = None;
                let present_gpu = self.present_gpu.as_ref().expect("checked present_gpu");
                self.cross_adapter = Some(CrossAdapterBridge::new(
                    &self.decode_gpu,
                    present_gpu,
                    input_size,
                    output_size,
                )?);
            }

            let prev_decode = self.pending_decode.take();

            // Stage 1: immediately submit the new frame's `CopySubresourceRegion` onto
            // `decode_gpu` into the idle `decode_staging[decode_slot]` BEFORE waiting on the
            // previous frame so NVDEC + PCIe DMA stay saturated while we finish frame N-1.
            let (decode_slot, next_fence) = {
                let bridge = self
                    .cross_adapter
                    .as_mut()
                    .ok_or(WindowsVideoError::EncoderUnavailable)?;
                let decode_slot = bridge.decode_slot;
                // SAFETY: `texture` slice `slice` is a validated NV12 subresource on `decode_gpu`,
                // and `decode_staging[decode_slot]` is idle and matches `desc.Width x desc.Height`
                // so `pSrcBox = None` copies the full padded Y+UV subresource cleanly.
                unsafe {
                    self.decode_gpu.context.CopySubresourceRegion(
                        &bridge.decode_staging[decode_slot],
                        0,
                        0,
                        0,
                        0,
                        texture,
                        slice,
                        None,
                    );
                }
                match self.decode_gpu.begin_fence() {
                    Ok(fence) => {
                        bridge.decode_slot = 1 - decode_slot;
                        (decode_slot, fence)
                    }
                    Err(err) => {
                        if let Some(prev) = prev_decode {
                            let _ = self.decode_gpu.wait_fence(prev.fence_target);
                        }
                        let _ = self.decode_gpu.wait();
                        return Err(err);
                    }
                }
            };

            if let Some(fence_target) = next_fence {
                // Stage 2+3 for the previous frame (if still staged): wait for its earlier
                // `decode_gpu` fence, copy NV12 bytes across adapters, and submit to `present_gpu`.
                if let Some(prev) = prev_decode
                    && let Err(err) = self.advance_decode_to_present(prev, &mut ready)
                {
                    // Ensure `decode_gpu` finishes reading `texture` before returning Err.
                    let _ = self.decode_gpu.wait_fence(fence_target);
                    return Err(err);
                }
                self.pending_decode = Some(PendingDecode {
                    slot: decode_slot,
                    fence_target,
                    width,
                    height,
                    src_height: desc.Height,
                    input_color,
                    input_id,
                    rtp_timestamp,
                    started,
                });
                Ok((ready, true))
            } else {
                // Legacy WDDM 1.x fallback without `ID3D11Fence`: finish synchronously so caller
                // does not need to retain `texture_raw`.
                self.decode_gpu.wait()?;
                let current = PendingDecode {
                    slot: decode_slot,
                    fence_target: 0,
                    width,
                    height,
                    src_height: desc.Height,
                    input_color,
                    input_id,
                    rtp_timestamp,
                    started,
                };
                self.advance_decode_to_present(current, &mut ready)?;
                Ok((ready, false))
            }
        } else {
            // Tier 0: same-adapter zero-copy GPU NV12 -> immutable SharedBgra conversion.
            let needs_vp = self
                .tier0_vp
                .as_ref()
                .is_none_or(|(cached_in, cached_out, _)| {
                    *cached_in != input_size || *cached_out != output_size
                });
            if needs_vp {
                self.tier0_vp = None;
                let source_rect = RECT {
                    left: 0,
                    top: 0,
                    right: width as i32,
                    bottom: height as i32,
                };
                let vp = VideoProcessor::new_with_source_rect(
                    &self.decode_gpu,
                    input_size,
                    source_rect,
                    output_size,
                )?;
                self.tier0_vp = Some((input_size, output_size, vp));
            }
            let Some((_, _, vp)) = self.tier0_vp.as_ref() else {
                return Err(WindowsVideoError::EncoderUnavailable);
            };
            let output = Self::acquire_shared_bgra(
                &mut self.recycled_surfaces,
                &self.decode_gpu,
                output_size,
            )?;
            vp.blit(
                &self.decode_gpu,
                texture,
                slice,
                &output.texture,
                (input_color, DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709),
            )?;
            Ok((
                vec![ExportedFrame {
                    input_id,
                    rtp_timestamp,
                    texture: output,
                    preparation_us: started.elapsed().as_micros().min(u128::from(u32::MAX)) as u32,
                    cpu_upload: false,
                }],
                false,
            ))
        }
    }
}

fn sanitize_adapter_description(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut last_was_space = true;
    for ch in raw.chars() {
        match ch {
            '™' => {
                out.push_str("(TM)");
                last_was_space = false;
            }
            '®' => {
                out.push_str("(R)");
                last_was_space = false;
            }
            c if c.is_ascii_whitespace() => {
                if !last_was_space {
                    out.push(' ');
                    last_was_space = true;
                }
            }
            c if c.is_ascii() && !c.is_ascii_control() => {
                out.push(c);
                last_was_space = false;
            }
            _ => {}
        }
    }
    while out.ends_with(' ') {
        out.pop();
    }
    out
}

fn sanitize_adapter_luid(raw: &str) -> String {
    raw.trim()
        .chars()
        .filter(|c| c.is_ascii() && !c.is_ascii_control() && !c.is_ascii_whitespace())
        .collect()
}

fn truncate_ascii(text: &str, max_len: usize) -> &str {
    debug_assert!(text.is_ascii());
    text[..text.len().min(max_len)].trim_end()
}

fn format_single_adapter(description: &str, luid: &str, max_len: usize) -> String {
    let desc = sanitize_adapter_description(description);
    let luid = sanitize_adapter_luid(luid);
    if luid.is_empty() {
        return truncate_ascii(&desc, max_len).to_owned();
    }
    if desc.is_empty() {
        return truncate_ascii(&luid, max_len).to_owned();
    }
    let suffix = format!(" ({luid})");
    if suffix.len() >= max_len {
        return truncate_ascii(&luid, max_len).to_owned();
    }
    let trimmed_desc = truncate_ascii(&desc, max_len - suffix.len());
    if trimmed_desc.is_empty() {
        return truncate_ascii(&luid, max_len).to_owned();
    }
    format!("{trimmed_desc}{suffix}")
}

/// Formats a bounded (`<= 256` ASCII bytes) human-readable device summary:
/// - Same-adapter Tier 0: `"<decode_desc> (<decode_luid>)"`
/// - Cross-adapter Tier 1B: `"<decode_desc> (<decode_luid>) -> <present_desc> (<present_luid>)"`
fn format_device_summary(
    decode_desc: &str,
    decode_luid: &str,
    present: Option<(&str, &str)>,
) -> String {
    const SEP: &str = " -> ";
    let decode_luid_clean = sanitize_adapter_luid(decode_luid);
    let cross_present = present.filter(|(_, present_luid)| {
        let present_luid_clean = sanitize_adapter_luid(present_luid);
        !present_luid_clean.is_empty() && present_luid_clean != decode_luid_clean
    });
    let Some((present_desc, present_luid)) = cross_present else {
        return format_single_adapter(decode_desc, decode_luid, MAX_DECODE_DEVICE_LEN);
    };
    let decode_full = format_single_adapter(decode_desc, decode_luid, MAX_DECODE_DEVICE_LEN);
    let present_full = format_single_adapter(present_desc, present_luid, MAX_DECODE_DEVICE_LEN);
    if decode_full.len() + SEP.len() + present_full.len() <= MAX_DECODE_DEVICE_LEN {
        return format!("{decode_full}{SEP}{present_full}");
    }
    let available = MAX_DECODE_DEVICE_LEN - SEP.len();
    let half = available / 2;
    let (decode_budget, present_budget) = if decode_full.len() <= half {
        (decode_full.len(), available - decode_full.len())
    } else if present_full.len() <= half {
        (available - present_full.len(), present_full.len())
    } else {
        (half, available - half)
    };
    let decode_part = format_single_adapter(decode_desc, decode_luid, decode_budget);
    let present_part = format_single_adapter(present_desc, present_luid, present_budget);
    format!("{decode_part}{SEP}{present_part}")
}

/// Probes every hardware DXGI adapter and returns `(adapter_luid_hex, description, codecs)` for
/// `--probe` diagnostics.
pub fn probe_d3d11va_inventory() -> Vec<(String, String, Vec<String>)> {
    let Ok(_runtime) = Runtime::new() else {
        return Vec::new();
    };
    let Ok(adapters) = enumerate_hardware_adapters() else {
        return Vec::new();
    };
    let mut inventory = Vec::with_capacity(adapters.len());
    for adapter in adapters {
        let codecs = probe_d3d11va_supported_codecs(adapter.luid).unwrap_or_default();
        inventory.push((adapter.luid.to_hex(), adapter.description, codecs));
    }
    inventory
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_summary_formats_same_adapter_cross_adapter_sanitizes_and_bounds() {
        // Tier 0 same-adapter.
        assert_eq!(
            format_device_summary("AMD Radeon(TM) Graphics", "000000000000ceaf", None),
            "AMD Radeon(TM) Graphics (000000000000ceaf)"
        );

        // Tier 1B Optimus cross-adapter.
        assert_eq!(
            format_device_summary(
                "NVIDIA GeForce RTX 3060 Laptop GPU",
                "000000000000de4e",
                Some(("AMD Radeon(TM) Graphics", "000000000000ceaf")),
            ),
            "NVIDIA GeForce RTX 3060 Laptop GPU (000000000000de4e) -> AMD Radeon(TM) Graphics (000000000000ceaf)"
        );

        // Matching decode and present LUID collapses to single-adapter format.
        assert_eq!(
            format_device_summary(
                "NVIDIA GeForce RTX 3060 Laptop GPU",
                "000000000000de4e",
                Some(("NVIDIA GeForce RTX 3060 Laptop GPU", "000000000000de4e")),
            ),
            "NVIDIA GeForce RTX 3060 Laptop GPU (000000000000de4e)"
        );

        // Non-ASCII trademark/registered glyphs, control chars, and extra whitespace are normalized.
        assert_eq!(
            format_device_summary("  AMD\tRadeon™\nGraphics®  ", "000000000000ceaf", None),
            "AMD Radeon(TM) Graphics(R) (000000000000ceaf)"
        );

        // Empty description falls back to pure LUID without leading spaces or parens.
        assert_eq!(
            format_device_summary("   ", "000000000000de4e", None),
            "000000000000de4e"
        );

        // Very long descriptions stay strictly bounded <= 256 ASCII bytes while preserving LUIDs.
        let long_decode = "A".repeat(300);
        let long_present = "B".repeat(300);
        let single_bounded = format_device_summary(&long_decode, "000000000000de4e", None);
        assert!(single_bounded.len() <= MAX_DECODE_DEVICE_LEN);
        assert!(single_bounded.is_ascii());
        assert!(single_bounded.ends_with(" (000000000000de4e)"));

        let cross_bounded = format_device_summary(
            &long_decode,
            "000000000000de4e",
            Some((&long_present, "000000000000ceaf")),
        );
        assert!(cross_bounded.len() <= MAX_DECODE_DEVICE_LEN);
        assert!(cross_bounded.is_ascii());
        assert!(cross_bounded.contains(" (000000000000de4e) -> "));
        assert!(cross_bounded.ends_with(" (000000000000ceaf)"));
    }

    #[test]
    fn h273_nv12_color_space_maps_bt709_bt601_unspecified_and_rejects_hdr() {
        assert_eq!(
            map_h273_nv12_color_space(1, false, 1080),
            Ok(DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709)
        );
        assert_eq!(
            map_h273_nv12_color_space(1, true, 1080),
            Ok(DXGI_COLOR_SPACE_YCBCR_FULL_G22_LEFT_P709)
        );
        assert_eq!(
            map_h273_nv12_color_space(5, false, 1080),
            Ok(DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P601)
        );
        assert_eq!(
            map_h273_nv12_color_space(6, true, 1080),
            Ok(DXGI_COLOR_SPACE_YCBCR_FULL_G22_LEFT_P601)
        );
        assert_eq!(
            map_h273_nv12_color_space(2, false, 720),
            Ok(DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709)
        );
        assert_eq!(
            map_h273_nv12_color_space(2, false, 480),
            Ok(DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P601)
        );
        // BT.2020 NCL/CL rejected as unsupported HDR.
        assert_eq!(
            map_h273_nv12_color_space(9, false, 2160),
            Err(WindowsVideoError::UnsupportedHdr)
        );
        assert_eq!(
            map_h273_nv12_color_space(10, false, 2160),
            Err(WindowsVideoError::UnsupportedHdr)
        );
    }

    #[test]
    fn copy_nv12_staging_bytes_handles_equal_different_pitches_and_padded_source_height() {
        let width = 6_u32;
        let height = 4_u32;
        let total_rows = 6_usize; // 4 Y + 2 UV

        // Equal pitch + unpadded height fast path (pitch = 16, src_height = 4).
        let pitch = 16_usize;
        let mut src = vec![0xAA_u8; total_rows * pitch];
        let mut dst = vec![0x00_u8; total_rows * pitch];
        for row in 0..total_rows {
            for col in 0..width as usize {
                src[row * pitch + col] = (row * 16 + col + 1) as u8;
            }
        }
        // SAFETY: distinct `src` and `dst` Vec buffers sized for `total_rows * pitch`.
        unsafe {
            copy_nv12_staging_bytes(
                src.as_ptr(),
                pitch,
                height,
                dst.as_mut_ptr(),
                pitch,
                width,
                height,
            )
            .expect("equal pitch unpadded copy");
        }
        for row in 0..total_rows {
            assert_eq!(
                &dst[row * pitch..row * pitch + width as usize],
                &src[row * pitch..row * pitch + width as usize]
            );
        }

        // Padded decoder height (e.g. 4K 2160 inside 2176/2240 D3D11VA surface).
        let padded_height = 8_u32;
        let mut padded_src = vec![0xCC_u8; (padded_height as usize + 4) * pitch];
        for row in 0..height as usize {
            for col in 0..width as usize {
                padded_src[row * pitch + col] = (10 + row * 8 + col) as u8;
            }
        }
        for row in 0..(height as usize / 2) {
            for col in 0..width as usize {
                padded_src[(padded_height as usize + row) * pitch + col] =
                    (100 + row * 8 + col) as u8;
            }
        }
        let mut dst_padded_eq = vec![0x00_u8; total_rows * pitch];
        // SAFETY: distinct buffers sized for `padded_height + height/2` and `height + height/2`.
        unsafe {
            copy_nv12_staging_bytes(
                padded_src.as_ptr(),
                pitch,
                padded_height,
                dst_padded_eq.as_mut_ptr(),
                pitch,
                width,
                height,
            )
            .expect("padded height equal pitch copy");
        }
        for row in 0..height as usize {
            assert_eq!(
                &dst_padded_eq[row * pitch..row * pitch + width as usize],
                &padded_src[row * pitch..row * pitch + width as usize]
            );
        }
        for row in 0..(height as usize / 2) {
            assert_eq!(
                &dst_padded_eq[(height as usize + row) * pitch
                    ..(height as usize + row) * pitch + width as usize],
                &padded_src[(padded_height as usize + row) * pitch
                    ..(padded_height as usize + row) * pitch + width as usize]
            );
        }

        // Different pitch + padded source height (src_pitch = 16, dst_pitch = 12, src_height = 8).
        let dst_pitch = 12_usize;
        let mut dst2 = vec![0xEE_u8; total_rows * dst_pitch];
        // SAFETY: distinct `padded_src` and `dst2` Vec buffers sized for their respective pitches.
        unsafe {
            copy_nv12_staging_bytes(
                padded_src.as_ptr(),
                pitch,
                padded_height,
                dst2.as_mut_ptr(),
                dst_pitch,
                width,
                height,
            )
            .expect("mismatched pitch padded copy");
        }
        for row in 0..height as usize {
            assert_eq!(
                &dst2[row * dst_pitch..row * dst_pitch + width as usize],
                &padded_src[row * pitch..row * pitch + width as usize]
            );
            assert!(
                dst2[row * dst_pitch + width as usize..(row + 1) * dst_pitch]
                    .iter()
                    .all(|&b| b == 0xEE)
            );
        }
        for row in 0..(height as usize / 2) {
            assert_eq!(
                &dst2[(height as usize + row) * dst_pitch
                    ..(height as usize + row) * dst_pitch + width as usize],
                &padded_src[(padded_height as usize + row) * pitch
                    ..(padded_height as usize + row) * pitch + width as usize]
            );
            assert!(
                dst2[(height as usize + row) * dst_pitch + width as usize
                    ..(height as usize + row + 1) * dst_pitch]
                    .iter()
                    .all(|&b| b == 0xEE)
            );
        }

        // Reject odd dimensions, undersized src_height, and undersized pitches.
        // SAFETY: pointers are valid; errors return before dereference.
        let odd_width = unsafe {
            copy_nv12_staging_bytes(
                src.as_ptr(),
                pitch,
                height,
                dst.as_mut_ptr(),
                pitch,
                5,
                height,
            )
        };
        assert!(odd_width.is_err());
        // SAFETY: pointers are valid; errors return before dereference.
        let short_src_height = unsafe {
            copy_nv12_staging_bytes(
                src.as_ptr(),
                pitch,
                2,
                dst.as_mut_ptr(),
                pitch,
                width,
                height,
            )
        };
        assert!(short_src_height.is_err());
        // SAFETY: pointers are valid; errors return before dereference.
        let small_pitch = unsafe {
            copy_nv12_staging_bytes(
                src.as_ptr(),
                4,
                height,
                dst.as_mut_ptr(),
                pitch,
                width,
                height,
            )
        };
        assert!(small_pitch.is_err());
    }

    #[test]
    #[ignore = "requires dual-GPU Optimus hardware with AV1 D3D11VA"]
    fn bench_tier1b_4k_optimus_bridge() {
        let mut ctx =
            WindowsD3D11DecodeContext::new("av1", None).expect("open AV1 D3D11VA context");
        assert!(ctx.is_cross_adapter(), "expected Optimus cross-adapter");
        let desc = D3D11_TEXTURE2D_DESC {
            Width: 3840,
            Height: 2176,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_NV12,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: 0,
            CPUAccessFlags: 0,
            MiscFlags: 0,
        };
        let mut src_tex = None;
        // SAFETY: valid 4K NV12 texture on `decode_gpu`.
        unsafe {
            ctx.decode_gpu
                .device
                .CreateTexture2D(&desc, None, Some(&mut src_tex))
                .expect("create 4K NV12 texture");
        }
        let src_tex = src_tex.expect("src_tex");

        // Warmup 10 frames so clocks boost.
        let mut surfaces = Vec::new();
        for idx in 1..=10_u64 {
            // SAFETY: live `src_tex` on `decode_gpu` kept alive past `flush_all`.
            let (ready, _) = unsafe {
                ctx.export_nv12_surface_staged(
                    src_tex.as_raw(),
                    0,
                    3840,
                    2160,
                    1,
                    false,
                    idx,
                    idx as u32 * 1500,
                    Instant::now(),
                )
                .expect("warmup")
            };
            for frame in ready {
                surfaces.push(frame.texture);
                if surfaces.len() > 3 {
                    ctx.recycle_surface(surfaces.remove(0));
                }
            }
        }
        for frame in ctx.flush_all().expect("flush warmup") {
            ctx.recycle_surface(frame.texture);
        }
        surfaces.clear();

        // Measure 100 3-stage pipelined 4K frames with post-release surface recycling!
        let started = Instant::now();
        let mut produced = 0_usize;
        for idx in 1..=100_u64 {
            // SAFETY: live `src_tex` on `decode_gpu` kept alive past `flush_all`.
            let (ready, _) = unsafe {
                ctx.export_nv12_surface_staged(
                    src_tex.as_raw(),
                    0,
                    3840,
                    2160,
                    1,
                    false,
                    idx,
                    idx as u32 * 1500,
                    Instant::now(),
                )
                .expect("staged export")
            };
            for frame in ready {
                assert!(frame.cpu_upload);
                produced += 1;
                surfaces.push(frame.texture);
                if surfaces.len() > 3 {
                    ctx.recycle_surface(surfaces.remove(0));
                }
            }
        }
        for frame in ctx.flush_all().expect("flush tail") {
            assert!(frame.cpu_upload);
            produced += 1;
            surfaces.push(frame.texture);
        }
        let elapsed = started.elapsed();
        assert_eq!(produced, 100);
        eprintln!(
            "100f 3-STAGE+RECYCLED TIER1B 4K (under live GPU): avg={:.2}ms/frame ({:.1} FPS)",
            elapsed.as_secs_f64() * 1000.0 / 100.0,
            100.0 / elapsed.as_secs_f64(),
        );
    }
}

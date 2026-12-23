//! Synchronous system H.264 MFT, confined to the decode worker. Accept only actual
//! D3D11 decoder-bound NV12 surfaces; system-memory/software output is a failure.
#![allow(
    unsafe_code,
    reason = "audited MF/D3D11 decoder ownership and bounded buffer access"
)]
use crate::{
    WindowsVideoError,
    gpu::{Converter, Gpu},
    presentation::SharedBgra,
    runtime::Runtime,
};
use std::{
    collections::VecDeque,
    mem::ManuallyDrop,
    time::{Duration, Instant},
};
use tungstn_media::VideoResolution;
use windows::{
    Win32::{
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
                Converter::new(&self.gpu, size, size)?.blit(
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

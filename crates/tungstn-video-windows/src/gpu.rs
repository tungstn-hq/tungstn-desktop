//! D3D11 device and SDR/HDR video conversion. All context calls stay on one owner.
#![allow(
    unsafe_code,
    reason = "audited D3D11 COM calls with owned textures and bounded query waits"
)]
use crate::{
    WindowsVideoError,
    display_color::DisplayColorMode,
    tonemap::{HdrToneMapper, ToneMapConfig},
};
use std::{
    cell::RefCell,
    mem::ManuallyDrop,
    time::{Duration, Instant},
};
use tungstn_media::{ScreenShareSource, VideoResolution};
use windows::{
    Win32::{
        Foundation::{HMODULE, RECT},
        Graphics::{
            Direct3D::D3D_DRIVER_TYPE_HARDWARE,
            Direct3D11::*,
            Dxgi::{Common::*, IDXGIDevice},
        },
    },
    core::Interface,
};

pub(crate) struct Gpu {
    pub device: ID3D11Device,
    pub context: ID3D11DeviceContext,
    pub luid: String,
    event_query: RefCell<Option<ID3D11Query>>,
}
impl Gpu {
    pub fn new() -> Result<Self, WindowsVideoError> {
        let (mut device, mut context) = (None, None);
        // SAFETY: valid out pointers, hardware-only device, native device/context COM owners.
        unsafe {
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )?;
        }
        let device = device.ok_or(WindowsVideoError::EncoderUnavailable)?;
        let context = context.ok_or(WindowsVideoError::EncoderUnavailable)?;
        let multithread: ID3D11Multithread = context.cast()?;
        // SAFETY: MF's asynchronous transform can use the same device from its threads.
        unsafe {
            let _ = multithread.SetMultithreadProtected(true);
        }
        let dxgi: IDXGIDevice = device.cast()?;
        // SAFETY: owned device; adapter descriptor contains no borrowed memory.
        let desc = unsafe { dxgi.GetAdapter()?.GetDesc()? };
        let luid = format!(
            "{:08x}{:08x}",
            desc.AdapterLuid.HighPart as u32, desc.AdapterLuid.LowPart
        );
        Ok(Self {
            device,
            context,
            luid,
            event_query: RefCell::new(None),
        })
    }

    pub fn texture(
        &self,
        size: VideoResolution,
        format: DXGI_FORMAT,
    ) -> Result<ID3D11Texture2D, WindowsVideoError> {
        let desc = D3D11_TEXTURE2D_DESC {
            Width: size.width(),
            Height: size.height(),
            MipLevels: 1,
            ArraySize: 1,
            Format: format,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: D3D11_BIND_RENDER_TARGET.0 as u32 | D3D11_BIND_SHADER_RESOURCE.0 as u32,
            ..Default::default()
        };
        let mut texture = None;
        // SAFETY: validated even dimensions; no borrowed initial data.
        unsafe {
            self.device
                .CreateTexture2D(&desc, None, Some(&mut texture))?;
        }
        texture.ok_or(WindowsVideoError::EncoderUnavailable)
    }

    pub fn wait(&self) -> Result<(), WindowsVideoError> {
        let query = if let Some(reused) = self.event_query.borrow_mut().take() {
            reused
        } else {
            let mut created = None;
            // SAFETY: query object remains alive until completion/failure; no input is reused here.
            unsafe {
                self.device.CreateQuery(
                    &D3D11_QUERY_DESC {
                        Query: D3D11_QUERY_EVENT,
                        MiscFlags: 0,
                    },
                    Some(&mut created),
                )?;
            }
            created.ok_or(WindowsVideoError::EncoderUnavailable)?
        };
        // SAFETY: serialized immediate context. Query fences every preceding write.
        unsafe {
            self.context.End(&query);
            self.context.Flush();
        }
        let deadline = Instant::now() + Duration::from_millis(250);
        loop {
            let mut done = 0_u32;
            // SAFETY: query output is one Win32 BOOL. S_FALSE is success with done still zero.
            unsafe {
                self.context
                    .GetData(&query, Some((&mut done as *mut u32).cast()), 4, 0)?;
            }
            if done != 0 {
                *self.event_query.borrow_mut() = Some(query);
                return Ok(());
            }
            if Instant::now() >= deadline {
                // Leave event_query empty so an unfinished query is never reused.
                return Err(WindowsVideoError::Timeout);
            }
            std::thread::sleep(Duration::from_millis(1));
        }
    }
}

struct VideoProcessor {
    enumerator: ID3D11VideoProcessorEnumerator,
    processor: ID3D11VideoProcessor,
    input_size: VideoResolution,
    output_size: VideoResolution,
}

impl VideoProcessor {
    fn new(
        gpu: &Gpu,
        input_size: VideoResolution,
        output_size: VideoResolution,
    ) -> Result<Self, WindowsVideoError> {
        let video: ID3D11VideoDevice = gpu.device.cast()?;
        // SAFETY: exact physical dimensions and progressive SDR frames.
        let enumerator = unsafe {
            video.CreateVideoProcessorEnumerator(&D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
                InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
                InputWidth: input_size.width(),
                InputHeight: input_size.height(),
                OutputWidth: output_size.width(),
                OutputHeight: output_size.height(),
                Usage: D3D11_VIDEO_USAGE_PLAYBACK_NORMAL,
                InputFrameRate: DXGI_RATIONAL {
                    Numerator: 60,
                    Denominator: 1,
                },
                OutputFrameRate: DXGI_RATIONAL {
                    Numerator: 60,
                    Denominator: 1,
                },
            })?
        };
        // SAFETY: the enumerator owns the validated processor capabilities for this device.
        let processor = unsafe { video.CreateVideoProcessor(&enumerator, 0)? };
        Ok(Self {
            enumerator,
            processor,
            input_size,
            output_size,
        })
    }

    fn blit(
        &self,
        gpu: &Gpu,
        input: &ID3D11Texture2D,
        slice: u32,
        output: &ID3D11Texture2D,
        colors: (DXGI_COLOR_SPACE_TYPE, DXGI_COLOR_SPACE_TYPE),
    ) -> Result<(), WindowsVideoError> {
        let video: ID3D11VideoDevice = gpu.device.cast()?;
        let context: ID3D11VideoContext1 = gpu.context.cast()?;
        let mut input_view = None;
        let mut output_view = None;
        // SAFETY: views reference owned textures. The zeroed union selects mip/slice zero.
        unsafe {
            video.CreateVideoProcessorInputView(
                input,
                &self.enumerator,
                &D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
                    ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
                    Anonymous: D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC_0 {
                        Texture2D: D3D11_TEX2D_VPIV {
                            MipSlice: 0,
                            ArraySlice: slice,
                        },
                    },
                    ..Default::default()
                },
                Some(&mut input_view),
            )?;
            video.CreateVideoProcessorOutputView(
                output,
                &self.enumerator,
                &D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
                    ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
                    ..Default::default()
                },
                Some(&mut output_view),
            )?;
        }
        let input_view = input_view.ok_or(WindowsVideoError::EncoderUnavailable)?;
        let output_view = output_view.ok_or(WindowsVideoError::EncoderUnavailable)?;
        let input_rect = RECT {
            left: 0,
            top: 0,
            right: self.input_size.width() as i32,
            bottom: self.input_size.height() as i32,
        };
        let output_rect = RECT {
            left: 0,
            top: 0,
            right: self.output_size.width() as i32,
            bottom: self.output_size.height() as i32,
        };
        let mut stream = D3D11_VIDEO_PROCESSOR_STREAM {
            Enable: true.into(),
            pInputSurface: ManuallyDrop::new(Some(input_view)),
            ..Default::default()
        };
        // SAFETY: processor/views live through the call and the GPU completion query. No texture
        // is recycled on timeout. Color describes actual BGRA SDR -> limited-range BT.709 NV12.
        let result = unsafe {
            context.VideoProcessorSetStreamSourceRect(&self.processor, 0, true, Some(&input_rect));
            context.VideoProcessorSetStreamDestRect(&self.processor, 0, true, Some(&output_rect));
            context.VideoProcessorSetOutputTargetRect(&self.processor, true, Some(&output_rect));
            context.VideoProcessorSetStreamColorSpace1(&self.processor, 0, colors.0);
            context.VideoProcessorSetOutputColorSpace1(&self.processor, colors.1);
            context.VideoProcessorBlt(
                &self.processor,
                &output_view,
                0,
                std::slice::from_ref(&stream),
            )
        };
        // SAFETY: windows-rs exposes COM fields as ManuallyDrop; this is their single owner.
        unsafe {
            ManuallyDrop::drop(&mut stream.pInputSurface);
        }
        result?;
        gpu.wait()?;
        Ok(())
    }
}

pub(crate) struct Converter {
    sdr_vp: VideoProcessor,
    tonemapper: Option<HdrToneMapper>,
    hdr_vp: Option<VideoProcessor>,
}
impl Converter {
    pub fn new(
        gpu: &Gpu,
        input_size: VideoResolution,
        output_size: VideoResolution,
    ) -> Result<Self, WindowsVideoError> {
        let sdr_vp = VideoProcessor::new(gpu, input_size, output_size)?;
        Ok(Self {
            sdr_vp,
            tonemapper: None,
            hdr_vp: None,
        })
    }

    pub(crate) fn set_mode(
        &mut self,
        gpu: &Gpu,
        mode: DisplayColorMode,
    ) -> Result<(), WindowsVideoError> {
        if mode.uses_fp16() {
            let output_size = self.sdr_vp.output_size;
            let tonemapper = match self.tonemapper.take() {
                Some(existing) => existing,
                None => HdrToneMapper::new(gpu, output_size)?,
            };
            let hdr_vp = if self.sdr_vp.input_size != output_size {
                match self.hdr_vp.take() {
                    Some(existing) => Some(existing),
                    None => Some(VideoProcessor::new(gpu, output_size, output_size)?),
                }
            } else {
                None
            };
            self.tonemapper = Some(tonemapper);
            self.hdr_vp = hdr_vp;
        } else {
            self.tonemapper = None;
            self.hdr_vp = None;
        }
        Ok(())
    }

    pub(crate) fn convert_frame(
        &mut self,
        gpu: &Gpu,
        input: &ID3D11Texture2D,
        source: ScreenShareSource,
        mode: DisplayColorMode,
    ) -> Result<Option<ID3D11Texture2D>, WindowsVideoError> {
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        // SAFETY: owned D3D11 texture with valid output descriptor pointer.
        unsafe {
            input.GetDesc(&mut desc);
        }
        if desc.Format != mode.expected_dxgi_format() {
            return Ok(None);
        }
        if !mode.uses_fp16() {
            return self.convert(gpu, input).map(Some);
        }
        let config = ToneMapConfig::from_source_mode(source, mode)
            .ok_or(WindowsVideoError::InvalidConfiguration)?;
        if self.tonemapper.is_none() {
            self.set_mode(gpu, mode)?;
        }
        // Stage 1: FP16 scRGB -> BGRA8 sRGB render target (no intermediate GPU wait).
        let tonemapped = self
            .tonemapper
            .as_mut()
            .ok_or(WindowsVideoError::InvalidConfiguration)?
            .render(gpu, input, config)?;
        // Stage 2: 1:1 BGRA8 sRGB -> limited-range BT.709 NV12 with one single gpu.wait().
        let output = gpu.texture(self.sdr_vp.output_size, DXGI_FORMAT_NV12)?;
        let vp = self.hdr_vp.as_ref().unwrap_or(&self.sdr_vp);
        vp.blit(
            gpu,
            tonemapped,
            0,
            &output,
            (
                DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
                DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709,
            ),
        )?;
        Ok(Some(output))
    }

    pub fn convert(
        &self,
        gpu: &Gpu,
        input: &ID3D11Texture2D,
    ) -> Result<ID3D11Texture2D, WindowsVideoError> {
        let output = gpu.texture(self.sdr_vp.output_size, DXGI_FORMAT_NV12)?;
        self.blit(
            gpu,
            input,
            0,
            &output,
            DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
            DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709,
        )?;
        Ok(output)
    }

    pub fn blit(
        &self,
        gpu: &Gpu,
        input: &ID3D11Texture2D,
        slice: u32,
        output: &ID3D11Texture2D,
        input_color: DXGI_COLOR_SPACE_TYPE,
        output_color: DXGI_COLOR_SPACE_TYPE,
    ) -> Result<(), WindowsVideoError> {
        self.sdr_vp
            .blit(gpu, input, slice, output, (input_color, output_color))
    }
}

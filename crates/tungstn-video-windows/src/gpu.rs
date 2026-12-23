//! D3D11 device and SDR video-processor conversion. All context calls stay on one owner.
#![allow(
    unsafe_code,
    reason = "audited D3D11 COM calls with owned textures and bounded query waits"
)]
use crate::WindowsVideoError;
use std::{
    mem::ManuallyDrop,
    time::{Duration, Instant},
};
use tungstn_media::VideoResolution;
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
}
impl Gpu {
    pub fn require_sdr(&self) -> Result<(), WindowsVideoError> {
        use windows::Win32::Graphics::Dxgi::{
            CreateDXGIFactory1, DXGI_ERROR_NOT_FOUND, IDXGIFactory1, IDXGIOutput6,
        };
        // Windows can span displays on other adapters. Until HDR-to-SDR conversion is
        // qualified, conservatively reject any attached HDR output, including hybrid GPUs.
        // SAFETY: enumeration returns owned COM references; no borrowed output survives.
        unsafe {
            let factory: IDXGIFactory1 = CreateDXGIFactory1()?;
            for adapter_index in 0..64 {
                let adapter = match factory.EnumAdapters1(adapter_index) {
                    Ok(adapter) => adapter,
                    Err(error) if error.code() == DXGI_ERROR_NOT_FOUND => return Ok(()),
                    Err(error) => return Err(error.into()),
                };
                for output_index in 0..64 {
                    let output = match adapter.EnumOutputs(output_index) {
                        Ok(output) => output,
                        Err(error) if error.code() == DXGI_ERROR_NOT_FOUND => break,
                        Err(error) => return Err(error.into()),
                    };
                    let description = output.cast::<IDXGIOutput6>()?.GetDesc1()?;
                    if description.AttachedToDesktop.as_bool()
                        && description.ColorSpace != DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709
                    {
                        return Err(WindowsVideoError::UnsupportedHdr);
                    }
                }
            }
        }
        Err(WindowsVideoError::UnsupportedSystem)
    }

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
        let mut query = None;
        // SAFETY: query object remains alive until completion/failure; no input is reused here.
        unsafe {
            self.device.CreateQuery(
                &D3D11_QUERY_DESC {
                    Query: D3D11_QUERY_EVENT,
                    MiscFlags: 0,
                },
                Some(&mut query),
            )?;
        }
        let query = query.ok_or(WindowsVideoError::EncoderUnavailable)?;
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
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err(WindowsVideoError::Timeout);
            }
            std::thread::sleep(Duration::from_millis(1));
        }
    }
}

pub(crate) struct Converter {
    enumerator: ID3D11VideoProcessorEnumerator,
    processor: ID3D11VideoProcessor,
    input_size: VideoResolution,
    output_size: VideoResolution,
}
impl Converter {
    pub fn new(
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
    pub fn convert(
        &self,
        gpu: &Gpu,
        input: &ID3D11Texture2D,
    ) -> Result<ID3D11Texture2D, WindowsVideoError> {
        let output = gpu.texture(self.output_size, DXGI_FORMAT_NV12)?;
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
            context.VideoProcessorSetStreamColorSpace1(&self.processor, 0, input_color);
            context.VideoProcessorSetOutputColorSpace1(&self.processor, output_color);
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

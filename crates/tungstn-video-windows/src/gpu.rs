//! D3D11 device, DXGI hardware adapter selection, and SDR/HDR video conversion.
//!
//! All D3D11 immediate-context calls stay on one owner. Hardware DXGI adapter selection logic is
//! kept pure-Rust and compiled under `#[cfg(any(target_os = "windows", test))]` so Linux CI can
//! exercise multi-GPU / Optimus adapter policy deterministically.

/// PCI vendor ID for NVIDIA hardware adapters (`0x10DE`).
pub(crate) const NVIDIA_VENDOR_ID: u32 = 0x10DE;
/// PCI vendor ID for Microsoft software adapters such as the Basic Render Driver (`0x1414`).
pub(crate) const MICROSOFT_VENDOR_ID: u32 = 0x1414;
/// `DXGI_ADAPTER_FLAG_SOFTWARE` bit mask (`2`).
pub(crate) const DXGI_ADAPTER_FLAG_SOFTWARE_BIT: u32 = 2;

/// Platform-independent representation of a DXGI adapter `LUID`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct AdapterLuid {
    pub high: i32,
    pub low: u32,
}

impl AdapterLuid {
    /// Formats the adapter LUID as a 16-character lowercase hexadecimal string matching existing
    /// Tungstn implementation IDs (`"{high:08x}{low:08x}"`).
    pub(crate) fn to_hex(self) -> String {
        format!("{:08x}{:08x}", self.high as u32, self.low)
    }

    #[cfg(target_os = "windows")]
    pub(crate) const fn from_win32(luid: windows::Win32::Foundation::LUID) -> Self {
        Self {
            high: luid.HighPart,
            low: luid.LowPart,
        }
    }
}

/// Snapshot of a DXGI adapter's identity and memory metadata used for hardware selection.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct HardwareAdapterInfo {
    pub luid: AdapterLuid,
    pub vendor_id: u32,
    pub device_id: u32,
    pub dedicated_video_memory: u64,
    pub description: String,
    pub flags: u32,
}

impl HardwareAdapterInfo {
    /// Returns `true` when this adapter is a real hardware GPU (excluding Microsoft software
    /// renderers `0x1414` and adapters carrying `DXGI_ADAPTER_FLAG_SOFTWARE`).
    pub(crate) const fn is_hardware(&self) -> bool {
        self.vendor_id != MICROSOFT_VENDOR_ID && (self.flags & DXGI_ADAPTER_FLAG_SOFTWARE_BIT) == 0
    }

    /// Returns `true` when this adapter is a hardware NVIDIA GPU (`0x10DE`).
    pub(crate) const fn is_nvidia(&self) -> bool {
        self.is_hardware() && self.vendor_id == NVIDIA_VENDOR_ID
    }
}

/// Selects the preferred hardware NVIDIA DXGI adapter (`0x10DE`), excluding software adapters and
/// Microsoft `0x1414`.
///
/// Prefers the hardware NVIDIA adapter owning `target_monitor_luid` when present (minimizing
/// cross-adapter copies on multi-GPU desktops and MUXed laptops); otherwise picks the hardware
/// NVIDIA adapter with the highest `dedicated_video_memory` (first enumerated wins ties).
pub(crate) fn select_nvidia_adapter(
    adapters: &[HardwareAdapterInfo],
    target_monitor_luid: Option<AdapterLuid>,
) -> Option<HardwareAdapterInfo> {
    if let Some(target_luid) = target_monitor_luid
        && let Some(matched) = adapters
            .iter()
            .find(|adapter| adapter.is_nvidia() && adapter.luid == target_luid)
    {
        return Some(matched.clone());
    }

    let mut best: Option<&HardwareAdapterInfo> = None;
    for adapter in adapters.iter().filter(|adapter| adapter.is_nvidia()) {
        if best
            .is_none_or(|current| adapter.dedicated_video_memory > current.dedicated_video_memory)
        {
            best = Some(adapter);
        }
    }
    best.cloned()
}

#[cfg(target_os = "windows")]
pub(crate) use d3d::*;

#[cfg(target_os = "windows")]
mod d3d {
    #![allow(
        unsafe_code,
        reason = "audited D3D11/DXGI COM calls with owned textures, cached views, and bounded query waits"
    )]

    use super::{AdapterLuid, DXGI_ADAPTER_FLAG_SOFTWARE_BIT, HardwareAdapterInfo};
    use crate::{
        WindowsVideoError,
        display_color::DisplayColorMode,
        sources,
        tonemap::{HdrToneMapper, ToneMapConfig},
    };
    use std::{
        cell::{Cell, RefCell},
        mem::ManuallyDrop,
        time::{Duration, Instant},
    };
    use tungstn_media::{ScreenShareSource, VideoResolution};
    use windows::{
        Win32::{
            Foundation::{HMODULE, HWND, RECT, S_FALSE, S_OK},
            Graphics::{
                Direct3D::{D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_UNKNOWN},
                Direct3D11::*,
                Dxgi::{
                    Common::*, CreateDXGIFactory1, DXGI_ADAPTER_DESC1, DXGI_ADAPTER_FLAG_SOFTWARE,
                    DXGI_ERROR_NOT_FOUND, IDXGIAdapter, IDXGIDevice, IDXGIFactory1,
                },
                Gdi::{HMONITOR, MONITOR_DEFAULTTONEAREST, MonitorFromWindow},
            },
        },
        core::Interface,
    };

    const _: () = assert!(DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 == DXGI_ADAPTER_FLAG_SOFTWARE_BIT);

    fn decode_wide_z(buf: &[u16]) -> String {
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..len])
    }

    fn adapter_info_from_desc1(desc: &DXGI_ADAPTER_DESC1) -> HardwareAdapterInfo {
        HardwareAdapterInfo {
            luid: AdapterLuid::from_win32(desc.AdapterLuid),
            vendor_id: desc.VendorId,
            device_id: desc.DeviceId,
            dedicated_video_memory: desc.DedicatedVideoMemory as u64,
            description: decode_wide_z(&desc.Description),
            flags: desc.Flags,
        }
    }

    /// Enumerates all hardware DXGI adapters, excluding software renderers (`0x1414` and
    /// `DXGI_ADAPTER_FLAG_SOFTWARE`).
    pub(crate) fn enumerate_hardware_adapters()
    -> Result<Vec<HardwareAdapterInfo>, WindowsVideoError> {
        // SAFETY: CreateDXGIFactory1 returns an owned IDXGIFactory1 COM reference.
        let factory: IDXGIFactory1 = unsafe { CreateDXGIFactory1()? };
        let mut adapters = Vec::new();
        for index in 0..64 {
            // SAFETY: bounded DXGI enumeration returning owned IDXGIAdapter1 references.
            let adapter = match unsafe { factory.EnumAdapters1(index) } {
                Ok(adapter) => adapter,
                Err(error) if error.code() == DXGI_ERROR_NOT_FOUND => break,
                Err(error) => return Err(error.into()),
            };
            // SAFETY: owned IDXGIAdapter1; GetDesc1 copies scalar descriptor fields.
            let desc = unsafe { adapter.GetDesc1()? };
            let info = adapter_info_from_desc1(&desc);
            if info.is_hardware() {
                adapters.push(info);
            }
        }
        Ok(adapters)
    }

    /// Resolves the DXGI adapter LUID driving the display hosting `source`, if determinable.
    pub(crate) fn monitor_adapter_luid(
        source: ScreenShareSource,
    ) -> Result<Option<AdapterLuid>, WindowsVideoError> {
        let Some(hmonitor) = resolve_source_hmonitor(source)? else {
            return Ok(None);
        };
        let gdi_name = sources::monitor_name(hmonitor).map(|(name, _)| name);
        // SAFETY: CreateDXGIFactory1 returns an owned IDXGIFactory1 COM reference.
        let factory: IDXGIFactory1 = unsafe { CreateDXGIFactory1()? };
        let mut name_fallback = None;
        for adapter_index in 0..64 {
            // SAFETY: bounded DXGI adapter enumeration returning owned COM references.
            let adapter = match unsafe { factory.EnumAdapters1(adapter_index) } {
                Ok(adapter) => adapter,
                Err(error) if error.code() == DXGI_ERROR_NOT_FOUND => break,
                Err(error) => return Err(error.into()),
            };
            // SAFETY: owned IDXGIAdapter1; GetDesc1 copies scalar descriptor fields.
            let adapter_desc = unsafe { adapter.GetDesc1()? };
            let adapter_luid = AdapterLuid::from_win32(adapter_desc.AdapterLuid);
            for output_index in 0..64 {
                // SAFETY: bounded DXGI output enumeration returning owned COM references.
                let output = match unsafe { adapter.EnumOutputs(output_index) } {
                    Ok(output) => output,
                    Err(error) if error.code() == DXGI_ERROR_NOT_FOUND => break,
                    Err(error) => return Err(error.into()),
                };
                // SAFETY: owned IDXGIOutput; GetDesc copies scalar descriptor fields.
                let out_desc = unsafe { output.GetDesc()? };
                if !out_desc.AttachedToDesktop.as_bool() {
                    continue;
                }
                if out_desc.Monitor == hmonitor {
                    return Ok(Some(adapter_luid));
                }
                if name_fallback.is_none()
                    && let Some(expected_name) = gdi_name.as_deref()
                    && decode_wide_z(&out_desc.DeviceName) == expected_name
                {
                    name_fallback = Some(adapter_luid);
                }
            }
        }
        Ok(name_fallback)
    }

    fn resolve_source_hmonitor(
        source: ScreenShareSource,
    ) -> Result<Option<HMONITOR>, WindowsVideoError> {
        match source {
            ScreenShareSource::WindowsDisplay { monitor, .. } => {
                if monitor.get() > isize::MAX as u64 {
                    return Err(WindowsVideoError::SourceUnavailable);
                }
                Ok(Some(HMONITOR(monitor.get() as usize as *mut _)))
            }
            ScreenShareSource::WindowsWindow { window, .. } => {
                if window.get() > isize::MAX as u64 {
                    return Err(WindowsVideoError::SourceUnavailable);
                }
                let hwnd = HWND(window.get() as usize as *mut _);
                // SAFETY: MonitorFromWindow validates the opaque HWND without dereferencing it.
                let monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
                if monitor.0.is_null() {
                    Ok(None)
                } else {
                    Ok(Some(monitor))
                }
            }
            _ => Err(WindowsVideoError::SourceUnavailable),
        }
    }

    pub(crate) struct Gpu {
        pub device: ID3D11Device,
        pub context: ID3D11DeviceContext,
        pub luid: String,
        luid_raw: AdapterLuid,
        vendor_id: u32,
        description: String,
        event_query: RefCell<Option<ID3D11Query>>,
    }

    impl Gpu {
        /// Opens a D3D11 hardware device on the default system adapter (adapter 0).
        ///
        /// Preserved intact for `WindowsDecoder` and Media Foundation MFT paths.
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
            Self::from_device_and_context(device, context)
        }

        /// Opens a D3D11 hardware device pinned to the hardware DXGI adapter with `target_luid`.
        pub fn new_for_luid(target_luid: AdapterLuid) -> Result<Self, WindowsVideoError> {
            // SAFETY: CreateDXGIFactory1 returns an owned IDXGIFactory1 COM reference.
            let factory: IDXGIFactory1 = unsafe { CreateDXGIFactory1()? };
            let mut matched_adapter = None;
            for index in 0..64 {
                // SAFETY: bounded DXGI enumeration returning owned IDXGIAdapter1 references.
                let adapter = match unsafe { factory.EnumAdapters1(index) } {
                    Ok(adapter) => adapter,
                    Err(error) if error.code() == DXGI_ERROR_NOT_FOUND => break,
                    Err(error) => return Err(error.into()),
                };
                // SAFETY: owned IDXGIAdapter1; GetDesc1 copies scalar descriptor fields.
                let desc = unsafe { adapter.GetDesc1()? };
                let info = adapter_info_from_desc1(&desc);
                if info.is_hardware() && info.luid == target_luid {
                    matched_adapter = Some(adapter);
                    break;
                }
            }
            let adapter1 = matched_adapter.ok_or(WindowsVideoError::EncoderUnavailable)?;
            let adapter: IDXGIAdapter = adapter1.cast()?;
            let (mut device, mut context) = (None, None);
            // SAFETY: passing an explicit IDXGIAdapter requires D3D_DRIVER_TYPE_UNKNOWN per D3D11
            // contract; valid out pointers return owned device and immediate context COM interfaces.
            unsafe {
                D3D11CreateDevice(
                    &adapter,
                    D3D_DRIVER_TYPE_UNKNOWN,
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
            Self::from_device_and_context(device, context)
        }

        fn from_device_and_context(
            device: ID3D11Device,
            context: ID3D11DeviceContext,
        ) -> Result<Self, WindowsVideoError> {
            let multithread: ID3D11Multithread = context.cast()?;
            // SAFETY: MF's asynchronous transform, NVENC D3D11, and WGC share this device safely
            // when D3D11 multithread protection is enabled.
            unsafe {
                let _ = multithread.SetMultithreadProtected(true);
            }
            let dxgi: IDXGIDevice = device.cast()?;
            // SAFETY: owned device; adapter descriptor contains no borrowed memory.
            let desc = unsafe { dxgi.GetAdapter()?.GetDesc()? };
            let luid_raw = AdapterLuid::from_win32(desc.AdapterLuid);
            let luid = luid_raw.to_hex();
            let description = decode_wide_z(&desc.Description);
            Ok(Self {
                device,
                context,
                luid,
                luid_raw,
                vendor_id: desc.VendorId,
                description,
                event_query: RefCell::new(None),
            })
        }

        pub fn vendor_id(&self) -> u32 {
            self.vendor_id
        }

        pub fn luid_raw(&self) -> AdapterLuid {
            self.luid_raw
        }

        pub fn description(&self) -> &str {
            &self.description
        }

        /// Queries `ID3D11Device::GetDeviceRemovedReason` for mid-stream TDR diagnostics.
        pub fn device_removed_reason(&self) -> windows::core::Result<()> {
            // SAFETY: owned ID3D11Device; read-only status query.
            unsafe { self.device.GetDeviceRemovedReason() }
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

        /// Allocates a `D3D11_QUERY_EVENT` query for non-blocking GPU completion fences.
        pub fn create_event_query(&self) -> Result<ID3D11Query, WindowsVideoError> {
            let mut query = None;
            // SAFETY: owned D3D11 device with valid query descriptor and out pointer.
            unsafe {
                self.device.CreateQuery(
                    &D3D11_QUERY_DESC {
                        Query: D3D11_QUERY_EVENT,
                        MiscFlags: 0,
                    },
                    Some(&mut query),
                )?;
            }
            query.ok_or(WindowsVideoError::EncoderUnavailable)
        }

        /// Non-blockingly polls a previously `End()`ed `D3D11_QUERY_EVENT` via `GetData(..., 0)`.
        ///
        /// Passing `flags = 0` never blocks the CPU (returns immediately with `S_OK` or `S_FALSE`),
        /// while permitting the WDDM driver to flush pending cross-engine query state after
        /// `VideoProcessorBlt`. Explicitly distinguishes `S_OK`, `S_FALSE`, and error HRESULTs.
        pub fn poll_event_query(&self, query: &ID3D11Query) -> Result<bool, WindowsVideoError> {
            let async_obj: ID3D11Asynchronous = query.cast()?;
            let mut done = 0_u32;
            // SAFETY: `self.context` and `async_obj` are valid COM pointers on the same
            // serialized D3D11 immediate context; `D3D11_QUERY_EVENT` writes one 4-byte Win32
            // `BOOL` (`done`) on `S_OK`, leaves it untouched on `S_FALSE`, and never blocks.
            let hr = unsafe {
                (Interface::vtable(&self.context).GetData)(
                    self.context.as_raw(),
                    async_obj.as_raw(),
                    (&mut done as *mut u32).cast(),
                    4,
                    0,
                )
            };
            match hr {
                S_OK => Ok(done != 0),
                S_FALSE => Ok(false),
                _ => Err(windows::core::Error::from_hresult(hr).into()),
            }
        }

        pub fn wait(&self) -> Result<(), WindowsVideoError> {
            let query = if let Some(reused) = self.event_query.borrow_mut().take() {
                reused
            } else {
                self.create_event_query()?
            };
            // SAFETY: serialized immediate context. Query fences every preceding write.
            unsafe {
                self.context.End(&query);
                self.context.Flush();
            }
            let deadline = Instant::now() + Duration::from_millis(250);
            loop {
                if self.poll_event_query(&query)? {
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

    /// D3D11 video processor owning cached device/context interfaces and immutable rect state.
    ///
    /// Field declaration order is load-bearing: child interfaces (`processor`, `enumerator`)
    /// drop BEFORE parent interfaces (`video_context`, `video_device`).
    pub(crate) struct VideoProcessor {
        processor: ID3D11VideoProcessor,
        enumerator: ID3D11VideoProcessorEnumerator,
        video_context: ID3D11VideoContext1,
        video_device: ID3D11VideoDevice,
        last_colors: Cell<Option<(DXGI_COLOR_SPACE_TYPE, DXGI_COLOR_SPACE_TYPE)>>,
        input_size: VideoResolution,
        output_size: VideoResolution,
    }

    impl VideoProcessor {
        pub(crate) fn new(
            gpu: &Gpu,
            input_size: VideoResolution,
            output_size: VideoResolution,
        ) -> Result<Self, WindowsVideoError> {
            let video_device: ID3D11VideoDevice = gpu.device.cast()?;
            let video_context: ID3D11VideoContext1 = gpu.context.cast()?;
            // SAFETY: exact physical dimensions and progressive SDR frames.
            let enumerator = unsafe {
                video_device.CreateVideoProcessorEnumerator(
                    &D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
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
                    },
                )?
            };
            // SAFETY: the enumerator owns the validated processor capabilities for this device.
            let processor = unsafe { video_device.CreateVideoProcessor(&enumerator, 0)? };
            let input_rect = RECT {
                left: 0,
                top: 0,
                right: input_size.width() as i32,
                bottom: input_size.height() as i32,
            };
            let output_rect = RECT {
                left: 0,
                top: 0,
                right: output_size.width() as i32,
                bottom: output_size.height() as i32,
            };
            // SAFETY: `video_context` and `processor` belong to the same serialized D3D11
            // immediate context; disable auto-processing and configure fixed progressive rects once.
            unsafe {
                video_context.VideoProcessorSetStreamAutoProcessingMode(&processor, 0, false);
                video_context.VideoProcessorSetStreamFrameFormat(
                    &processor,
                    0,
                    D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
                );
                video_context.VideoProcessorSetStreamSourceRect(
                    &processor,
                    0,
                    true,
                    Some(&input_rect),
                );
                video_context.VideoProcessorSetStreamDestRect(
                    &processor,
                    0,
                    true,
                    Some(&output_rect),
                );
                video_context.VideoProcessorSetOutputTargetRect(
                    &processor,
                    true,
                    Some(&output_rect),
                );
            }
            Ok(Self {
                processor,
                enumerator,
                video_context,
                video_device,
                last_colors: Cell::new(None),
                input_size,
                output_size,
            })
        }

        pub(crate) fn input_size(&self) -> VideoResolution {
            self.input_size
        }

        pub(crate) fn output_size(&self) -> VideoResolution {
            self.output_size
        }

        pub(crate) fn create_output_view(
            &self,
            output: &ID3D11Texture2D,
        ) -> Result<ID3D11VideoProcessorOutputView, WindowsVideoError> {
            let mut output_view = None;
            // SAFETY: owned output texture and enumerator on the same D3D11 device.
            unsafe {
                self.video_device.CreateVideoProcessorOutputView(
                    output,
                    &self.enumerator,
                    &D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
                        ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
                        ..Default::default()
                    },
                    Some(&mut output_view),
                )?;
            }
            output_view.ok_or(WindowsVideoError::EncoderUnavailable)
        }

        fn blit(
            &self,
            gpu: &Gpu,
            input: &ID3D11Texture2D,
            slice: u32,
            output: &ID3D11Texture2D,
            colors: (DXGI_COLOR_SPACE_TYPE, DXGI_COLOR_SPACE_TYPE),
        ) -> Result<(), WindowsVideoError> {
            let output_view = self.create_output_view(output)?;
            self.submit_blit(input, slice, &output_view, colors)?;
            gpu.wait()?;
            Ok(())
        }

        fn blit_to_view_async(
            &self,
            gpu: &Gpu,
            input: &ID3D11Texture2D,
            slice: u32,
            output_view: &ID3D11VideoProcessorOutputView,
            colors: (DXGI_COLOR_SPACE_TYPE, DXGI_COLOR_SPACE_TYPE),
            completion_query: Option<&ID3D11Query>,
        ) -> Result<(), WindowsVideoError> {
            self.submit_blit(input, slice, output_view, colors)?;
            // SAFETY: serialized immediate context; optional event query fences the input texture
            // read before a single Flush submits work to the GPU without blocking the CPU.
            unsafe {
                if let Some(query) = completion_query {
                    gpu.context.End(query);
                }
                gpu.context.Flush();
            }
            Ok(())
        }

        pub(crate) fn submit_blit(
            &self,
            input: &ID3D11Texture2D,
            slice: u32,
            output_view: &ID3D11VideoProcessorOutputView,
            colors: (DXGI_COLOR_SPACE_TYPE, DXGI_COLOR_SPACE_TYPE),
        ) -> Result<(), WindowsVideoError> {
            let mut input_view = None;
            // SAFETY: views reference owned textures on `self.video_device`. The zeroed union
            // selects mip zero and caller-provided `slice`.
            unsafe {
                self.video_device.CreateVideoProcessorInputView(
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
            }
            let input_view = input_view.ok_or(WindowsVideoError::EncoderUnavailable)?;
            if self.last_colors.get() != Some(colors) {
                // SAFETY: `self.video_context` and `self.processor` belong to the same serialized
                // D3D11 immediate context; color-space enums are valid `DXGI_COLOR_SPACE_TYPE`.
                unsafe {
                    self.video_context.VideoProcessorSetStreamColorSpace1(
                        &self.processor,
                        0,
                        colors.0,
                    );
                    self.video_context
                        .VideoProcessorSetOutputColorSpace1(&self.processor, colors.1);
                }
                self.last_colors.set(Some(colors));
            }
            let mut stream = D3D11_VIDEO_PROCESSOR_STREAM {
                Enable: true.into(),
                pInputSurface: ManuallyDrop::new(Some(input_view)),
                ..Default::default()
            };
            // SAFETY: processor/views live through the VideoProcessorBlt call; caller owns either
            // `gpu.wait()` or deferred query retirement for the input surface.
            let result = unsafe {
                self.video_context.VideoProcessorBlt(
                    &self.processor,
                    output_view,
                    0,
                    std::slice::from_ref(&stream),
                )
            };
            // SAFETY: windows-rs exposes COM fields as ManuallyDrop; this is their single owner.
            unsafe {
                ManuallyDrop::drop(&mut stream.pInputSurface);
            }
            result?;
            Ok(())
        }
    }

    /// Cached `ID3D11VideoProcessorOutputView` handles bound to one pre-allocated NV12 ring
    /// texture, preserving enumerator compatibility across both SDR and scaled HDR/WCG paths.
    pub(crate) struct CachedNv12OutputView {
        sdr_view: ID3D11VideoProcessorOutputView,
        hdr_view: Option<(u64, ID3D11VideoProcessorOutputView)>,
    }

    pub(crate) struct Converter {
        sdr_vp: VideoProcessor,
        tonemapper: Option<HdrToneMapper>,
        last_tonemapped_bgra: Option<ID3D11Texture2D>,
        hdr_vp: Option<VideoProcessor>,
        hdr_vp_generation: u64,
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
                last_tonemapped_bgra: None,
                hdr_vp: None,
                hdr_vp_generation: 0,
            })
        }

        /// Returns the SDR BGRA8 output texture produced by the active `HdrToneMapper` pass, if
        /// an HDR/WCG frame has been tone-mapped in the current mode.
        pub(crate) fn tonemapped_bgra(&self) -> Option<&ID3D11Texture2D> {
            self.last_tonemapped_bgra.as_ref()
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
                    None => {
                        self.last_tonemapped_bgra = None;
                        HdrToneMapper::new(gpu, output_size)?
                    }
                };
                let hdr_vp = if self.sdr_vp.input_size != output_size {
                    match self.hdr_vp.take() {
                        Some(existing) => Some(existing),
                        None => {
                            self.hdr_vp_generation = self.hdr_vp_generation.wrapping_add(1).max(1);
                            Some(VideoProcessor::new(gpu, output_size, output_size)?)
                        }
                    }
                } else {
                    None
                };
                self.tonemapper = Some(tonemapper);
                self.hdr_vp = hdr_vp;
            } else {
                self.tonemapper = None;
                self.last_tonemapped_bgra = None;
                self.hdr_vp = None;
            }
            Ok(())
        }

        /// Pre-creates cached `ID3D11VideoProcessorOutputView` state for a pre-allocated NV12
        /// ring slot texture.
        pub(crate) fn create_nv12_output_view(
            &self,
            _gpu: &Gpu,
            output: &ID3D11Texture2D,
        ) -> Result<CachedNv12OutputView, WindowsVideoError> {
            let sdr_view = self.sdr_vp.create_output_view(output)?;
            let hdr_view = match self.hdr_vp.as_ref() {
                Some(vp) => Some((self.hdr_vp_generation, vp.create_output_view(output)?)),
                None => None,
            };
            Ok(CachedNv12OutputView { sdr_view, hdr_view })
        }

        fn blit_sdr_nv12_async(
            &self,
            gpu: &Gpu,
            input: &ID3D11Texture2D,
            cached_view: &CachedNv12OutputView,
            completion_query: Option<&ID3D11Query>,
        ) -> Result<(), WindowsVideoError> {
            let colors = (
                DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
                DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709,
            );
            self.sdr_vp.blit_to_view_async(
                gpu,
                input,
                0,
                &cached_view.sdr_view,
                colors,
                completion_query,
            )
        }

        /// Converts an SDR BGRA8 `input` texture directly into a pre-allocated NV12 texture using
        /// `cached_view`, ending with `End(completion_query)` + `Flush()` only (zero `gpu.wait()`).
        ///
        /// Returns `Ok(false)` when `input`'s DXGI format is not `DXGI_FORMAT_B8G8R8A8_UNORM`;
        /// returns `Ok(true)` when GPU conversion was submitted and fenced with `completion_query`.
        pub(crate) fn convert_sdr_into_nv12_async(
            &self,
            gpu: &Gpu,
            input: &ID3D11Texture2D,
            cached_view: &CachedNv12OutputView,
            completion_query: Option<&ID3D11Query>,
        ) -> Result<bool, WindowsVideoError> {
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            // SAFETY: owned D3D11 texture with valid output descriptor pointer.
            unsafe {
                input.GetDesc(&mut desc);
            }
            if desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM {
                return Ok(false);
            }
            if desc.Width < self.sdr_vp.input_size.width()
                || desc.Height < self.sdr_vp.input_size.height()
            {
                return Err(WindowsVideoError::InvalidConfiguration);
            }
            self.blit_sdr_nv12_async(gpu, input, cached_view, completion_query)?;
            Ok(true)
        }

        /// Converts `input` (SDR BGRA8 or WCG/HDR FP16 via `HdrToneMapper`) directly into the
        /// caller's pre-allocated NV12 texture using `cached_view`, ending with `Flush()` only
        /// (zero `gpu.wait()`).
        ///
        /// Returns `Ok(false)` when `input`'s DXGI format does not match `mode` (stale
        /// pre-`Recreate` frame); returns `Ok(true)` when GPU conversion was submitted and
        /// fenced with `completion_query`.
        #[allow(
            clippy::too_many_arguments,
            reason = "zero-copy async NV12 conversion path combining source/mode, pre-allocated ring slot, cached view, and WGC retirement fence"
        )]
        pub(crate) fn convert_into_nv12_async(
            &mut self,
            gpu: &Gpu,
            input: &ID3D11Texture2D,
            source: ScreenShareSource,
            mode: DisplayColorMode,
            output: &ID3D11Texture2D,
            cached_view: &mut CachedNv12OutputView,
            completion_query: Option<&ID3D11Query>,
        ) -> Result<bool, WindowsVideoError> {
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            // SAFETY: owned D3D11 texture with valid output descriptor pointer.
            unsafe {
                input.GetDesc(&mut desc);
            }
            if desc.Format != mode.expected_dxgi_format() {
                return Ok(false);
            }
            if !mode.uses_fp16() {
                if desc.Width < self.sdr_vp.input_size.width()
                    || desc.Height < self.sdr_vp.input_size.height()
                {
                    return Err(WindowsVideoError::InvalidConfiguration);
                }
                self.blit_sdr_nv12_async(gpu, input, cached_view, completion_query)?;
                return Ok(true);
            }
            let colors = (
                DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
                DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709,
            );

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
            if self.last_tonemapped_bgra.is_none() {
                self.last_tonemapped_bgra = Some(tonemapped.clone());
            }
            // Stage 2: 1:1 BGRA8 sRGB -> limited-range BT.709 NV12 via cached view + Flush only.
            if let Some(hdr_vp) = self.hdr_vp.as_ref() {
                let needs_view = !matches!(
                    cached_view.hdr_view.as_ref(),
                    Some((generation, _)) if *generation == self.hdr_vp_generation
                );
                if needs_view {
                    cached_view.hdr_view =
                        Some((self.hdr_vp_generation, hdr_vp.create_output_view(output)?));
                }
                let (_, output_view) = cached_view
                    .hdr_view
                    .as_ref()
                    .ok_or(WindowsVideoError::EncoderUnavailable)?;
                hdr_vp.blit_to_view_async(
                    gpu,
                    tonemapped,
                    0,
                    output_view,
                    colors,
                    completion_query,
                )?;
            } else {
                self.sdr_vp.blit_to_view_async(
                    gpu,
                    tonemapped,
                    0,
                    &cached_view.sdr_view,
                    colors,
                    completion_query,
                )?;
            }
            Ok(true)
        }

        #[cfg(test)]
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
            if self.last_tonemapped_bgra.is_none() {
                self.last_tonemapped_bgra = Some(tonemapped.clone());
            }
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

        #[cfg(any(test, feature = "qualification"))]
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
}

#[cfg(test)]
mod tests {
    use super::*;

    fn adapter(
        low: u32,
        vendor_id: u32,
        dedicated_vram_gb: u64,
        flags: u32,
        name: &str,
    ) -> HardwareAdapterInfo {
        HardwareAdapterInfo {
            luid: AdapterLuid { high: 0, low },
            vendor_id,
            device_id: 0x2520,
            dedicated_video_memory: dedicated_vram_gb * 1024 * 1024 * 1024,
            description: name.to_owned(),
            flags,
        }
    }

    #[test]
    fn adapter_luid_formats_fixed_width_hex() {
        let luid = AdapterLuid {
            high: 0x0000_0001,
            low: 0x0000_cafe,
        };
        assert_eq!(luid.to_hex(), "000000010000cafe");
    }

    #[test]
    fn select_nvidia_excludes_software_and_microsoft_basic_render_driver() {
        let adapters = vec![
            adapter(
                1,
                MICROSOFT_VENDOR_ID,
                0,
                0,
                "Microsoft Basic Render Driver",
            ),
            adapter(
                2,
                NVIDIA_VENDOR_ID,
                24,
                DXGI_ADAPTER_FLAG_SOFTWARE_BIT,
                "Spoofed Software NVIDIA",
            ),
            adapter(3, 0x8086, 1, 0, "Intel Iris Xe"),
        ];
        assert_eq!(select_nvidia_adapter(&adapters, None), None);
        assert_eq!(
            select_nvidia_adapter(&adapters, Some(AdapterLuid { high: 0, low: 2 })),
            None
        );
    }

    #[test]
    fn select_nvidia_prefers_monitor_owning_nvidia_adapter_over_higher_vram() {
        let rtx_3060 = adapter(10, NVIDIA_VENDOR_ID, 6, 0, "NVIDIA GeForce RTX 3060");
        let rtx_4090 = adapter(11, NVIDIA_VENDOR_ID, 24, 0, "NVIDIA GeForce RTX 4090");
        let adapters = vec![rtx_4090.clone(), rtx_3060.clone()];

        // Monitor is attached to RTX 3060 -> prefer RTX 3060 even though RTX 4090 has more VRAM.
        assert_eq!(
            select_nvidia_adapter(&adapters, Some(rtx_3060.luid)),
            Some(rtx_3060)
        );
        // Without a monitor LUID -> highest dedicated VRAM wins.
        assert_eq!(select_nvidia_adapter(&adapters, None), Some(rtx_4090));
    }

    #[test]
    fn select_nvidia_picks_highest_vram_when_monitor_is_on_igpu_optimus() {
        let amd_igpu = adapter(1, 0x1002, 1, 0, "AMD Radeon(TM) Graphics");
        let rtx_3060 = adapter(
            2,
            NVIDIA_VENDOR_ID,
            6,
            0,
            "NVIDIA GeForce RTX 3060 Laptop GPU",
        );
        let ms_basic = adapter(
            3,
            MICROSOFT_VENDOR_ID,
            0,
            DXGI_ADAPTER_FLAG_SOFTWARE_BIT,
            "Microsoft Basic Render Driver",
        );
        let adapters = vec![amd_igpu.clone(), rtx_3060.clone(), ms_basic];

        assert_eq!(
            select_nvidia_adapter(&adapters, Some(amd_igpu.luid)),
            Some(rtx_3060)
        );
    }

    #[test]
    fn select_nvidia_breaks_equal_vram_ties_deterministically_by_first_enumerated() {
        let first = adapter(20, NVIDIA_VENDOR_ID, 12, 0, "NVIDIA RTX 4070 #1");
        let second = adapter(21, NVIDIA_VENDOR_ID, 12, 0, "NVIDIA RTX 4070 #2");
        let adapters = vec![first.clone(), second];
        assert_eq!(select_nvidia_adapter(&adapters, None), Some(first));
    }
}

#[cfg(all(test, target_os = "windows"))]
mod gpu_tests {
    use super::*;
    use crate::{display_color::DisplayColorMode, runtime::Runtime};
    use std::{
        num::NonZeroU64,
        time::{Duration, Instant},
    };
    use tungstn_media::{ScreenShareSource, VideoResolution};
    use windows::Win32::Graphics::{
        Direct3D11::{ID3D11Query, ID3D11Texture2D},
        Dxgi::Common::{
            DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_NV12, DXGI_FORMAT_R16G16B16A16_FLOAT,
        },
    };

    fn sample_display_source() -> ScreenShareSource {
        ScreenShareSource::WindowsDisplay {
            monitor: NonZeroU64::new(1).expect("nonzero"),
            device_name_hash: 0,
        }
    }

    fn wait_query(gpu: &Gpu, query: &ID3D11Query, timeout: Duration, label: &str) {
        let deadline = Instant::now() + timeout;
        loop {
            if gpu.poll_event_query(query).expect(label) {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "{label}: D3D11_QUERY_EVENT did not retire within {timeout:?}"
            );
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    fn exercise_sdr_delayed_poll(gpu: &Gpu, size: VideoResolution, source: ScreenShareSource) {
        let mut converter = Converter::new(gpu, size, size).expect("SDR converter");
        let bgra = gpu
            .texture(size, DXGI_FORMAT_B8G8R8A8_UNORM)
            .expect("BGRA8 input");
        let fp16 = gpu
            .texture(size, DXGI_FORMAT_R16G16B16A16_FLOAT)
            .expect("FP16 input");
        let output = gpu.texture(size, DXGI_FORMAT_NV12).expect("NV12 output");
        let mut cached_view = converter
            .create_nv12_output_view(gpu, &output)
            .expect("cached NV12 view");
        let query = gpu.create_event_query().expect("event query");

        let converted = converter
            .convert_into_nv12_async(
                gpu,
                &bgra,
                source,
                DisplayColorMode::Sdr,
                &output,
                &mut cached_view,
                Some(&query),
            )
            .expect("SDR async convert");
        assert!(converted);

        // Wait 50 ms without submitting additional D3D11 work — this exact pattern
        // stalled indefinitely under D3D11_ASYNC_GETDATA_DONOTFLUSH.
        std::thread::sleep(Duration::from_millis(50));
        wait_query(gpu, &query, Duration::from_millis(250), "SDR delayed poll");

        // Verify direct SDR helper rejects FP16 mismatch and retires BGRA8 cleanly.
        assert!(
            !converter
                .convert_sdr_into_nv12_async(gpu, &fp16, &cached_view, Some(&query))
                .expect("SDR mismatch check")
        );
        assert!(
            converter
                .convert_sdr_into_nv12_async(gpu, &bgra, &cached_view, Some(&query))
                .expect("SDR direct helper convert")
        );
        wait_query(
            gpu,
            &query,
            Duration::from_millis(250),
            "SDR direct helper poll",
        );
    }

    struct BurstSlot {
        output: ID3D11Texture2D,
        view: CachedNv12OutputView,
        query: ID3D11Query,
    }

    fn exercise_pipelined_burst(gpu: &Gpu, size: VideoResolution, source: ScreenShareSource) {
        let mut converter = Converter::new(gpu, size, size).expect("burst converter");
        let bgra = gpu
            .texture(size, DXGI_FORMAT_B8G8R8A8_UNORM)
            .expect("BGRA8 burst input");
        let mut slots = Vec::with_capacity(4);
        for _ in 0..4 {
            let output = gpu.texture(size, DXGI_FORMAT_NV12).expect("NV12 slot");
            let view = converter
                .create_nv12_output_view(gpu, &output)
                .expect("cached slot view");
            let query = gpu.create_event_query().expect("slot query");
            slots.push(BurstSlot {
                output,
                view,
                query,
            });
        }

        // Run two consecutive 4-frame pipelined bursts reusing the exact same 4 queries.
        for round in 0..2 {
            for (slot_idx, slot) in slots.iter_mut().enumerate() {
                assert!(
                    converter
                        .convert_into_nv12_async(
                            gpu,
                            &bgra,
                            source,
                            DisplayColorMode::Sdr,
                            &slot.output,
                            &mut slot.view,
                            Some(&slot.query),
                        )
                        .expect("pipelined SDR convert"),
                    "round {round} slot {slot_idx} should convert"
                );
            }
            for (slot_idx, slot) in slots.iter().enumerate() {
                wait_query(
                    gpu,
                    &slot.query,
                    Duration::from_millis(250),
                    &format!("pipelined burst round {round} slot {slot_idx}"),
                );
            }
        }
    }

    fn exercise_hdr_and_mode_transitions(gpu: &Gpu, source: ScreenShareSource) {
        let size_640 = VideoResolution::new(640, 360).expect("640x360");
        let size_320 = VideoResolution::new(320, 180).expect("320x180");
        let hdr_mode = DisplayColorMode::Hdr {
            sdr_white_level_milli: 2_500,
            max_luminance_nits: 1_000,
        };

        for (in_size, out_size, label) in [
            (size_640, size_640, "HDR 1:1"),
            (size_640, size_320, "HDR scaled"),
        ] {
            let mut converter = Converter::new(gpu, in_size, out_size).expect("converter");
            let bgra = gpu
                .texture(in_size, DXGI_FORMAT_B8G8R8A8_UNORM)
                .expect("BGRA8 input");
            let fp16 = gpu
                .texture(in_size, DXGI_FORMAT_R16G16B16A16_FLOAT)
                .expect("FP16 input");
            let output = gpu
                .texture(out_size, DXGI_FORMAT_NV12)
                .expect("NV12 output");
            let mut cached_view = converter
                .create_nv12_output_view(gpu, &output)
                .expect("cached view");
            let query = gpu.create_event_query().expect("event query");

            // Initial SDR phase.
            converter
                .set_mode(gpu, DisplayColorMode::Sdr)
                .expect("set SDR");
            assert!(
                !converter
                    .convert_into_nv12_async(
                        gpu,
                        &fp16,
                        source,
                        DisplayColorMode::Sdr,
                        &output,
                        &mut cached_view,
                        Some(&query),
                    )
                    .expect("stale FP16 in SDR mode")
            );
            assert!(
                converter
                    .convert_into_nv12_async(
                        gpu,
                        &bgra,
                        source,
                        DisplayColorMode::Sdr,
                        &output,
                        &mut cached_view,
                        Some(&query),
                    )
                    .expect("initial SDR convert")
            );
            wait_query(
                gpu,
                &query,
                Duration::from_millis(250),
                &format!("{label} initial SDR"),
            );

            // Transition SDR -> HDR FP16.
            converter.set_mode(gpu, hdr_mode).expect("set HDR");
            assert!(
                !converter
                    .convert_into_nv12_async(
                        gpu,
                        &bgra,
                        source,
                        hdr_mode,
                        &output,
                        &mut cached_view,
                        Some(&query),
                    )
                    .expect("stale BGRA8 in HDR mode")
            );
            for frame in 0..2 {
                assert!(
                    converter
                        .convert_into_nv12_async(
                            gpu,
                            &fp16,
                            source,
                            hdr_mode,
                            &output,
                            &mut cached_view,
                            Some(&query),
                        )
                        .expect("HDR FP16 convert")
                );
                wait_query(
                    gpu,
                    &query,
                    Duration::from_millis(250),
                    &format!("{label} HDR frame {frame}"),
                );
            }

            // Transition HDR -> SDR.
            converter
                .set_mode(gpu, DisplayColorMode::Sdr)
                .expect("return to SDR");
            assert!(
                !converter
                    .convert_into_nv12_async(
                        gpu,
                        &fp16,
                        source,
                        DisplayColorMode::Sdr,
                        &output,
                        &mut cached_view,
                        Some(&query),
                    )
                    .expect("stale FP16 after return to SDR")
            );
            assert!(
                converter
                    .convert_into_nv12_async(
                        gpu,
                        &bgra,
                        source,
                        DisplayColorMode::Sdr,
                        &output,
                        &mut cached_view,
                        Some(&query),
                    )
                    .expect("post-HDR SDR convert")
            );
            wait_query(
                gpu,
                &query,
                Duration::from_millis(250),
                &format!("{label} return to SDR"),
            );
        }
    }

    fn exercise_async_query_retirement(gpu: &Gpu) {
        let size = VideoResolution::new(640, 360).expect("640x360");
        let source = sample_display_source();
        exercise_sdr_delayed_poll(gpu, size, source);
        exercise_pipelined_burst(gpu, size, source);
        exercise_hdr_and_mode_transitions(gpu, source);
    }

    #[test]
    #[ignore = "requires Windows hardware GPU / Media Foundation hardware codecs; run with -- --ignored --test-threads=1"]
    fn gpu_event_query_retirement_on_default_adapter() {
        let _runtime = Runtime::new().expect("runtime");
        let gpu = Gpu::new().expect("default D3D11 GPU");
        exercise_async_query_retirement(&gpu);
    }

    #[test]
    #[ignore = "requires Windows hardware GPU / Media Foundation hardware codecs; run with -- --ignored --test-threads=1"]
    fn gpu_event_query_retirement_on_nvidia_adapter() {
        let _runtime = Runtime::new().expect("runtime");
        let adapters = enumerate_hardware_adapters().expect("enumerate adapters");
        let Some(nvidia) = select_nvidia_adapter(&adapters, None) else {
            return;
        };
        let gpu = Gpu::new_for_luid(nvidia.luid).expect("NVIDIA D3D11 GPU");
        exercise_async_query_retirement(&gpu);
    }
}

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

/// Parses a case-insensitive `pci:VVVV:DDDD` GPU identifier into `(vendor_id, device_id)`.
pub(crate) fn parse_pci_device_id(spec: &str) -> Option<(u32, u32)> {
    let mut parts = spec.trim().split(':');
    let prefix = parts.next()?;
    let vendor_hex = parts.next()?;
    let device_hex = parts.next()?;
    if parts.next().is_some()
        || !prefix.eq_ignore_ascii_case("pci")
        || !(1..=4).contains(&vendor_hex.len())
        || !(1..=4).contains(&device_hex.len())
        || !vendor_hex.bytes().all(|b| b.is_ascii_hexdigit())
        || !device_hex.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return None;
    }
    let vendor_id = u32::from(u16::from_str_radix(vendor_hex, 16).ok()?);
    let device_id = u32::from(u16::from_str_radix(device_hex, 16).ok()?);
    if vendor_id == 0 {
        return None;
    }
    Some((vendor_id, device_id))
}

/// Resolves Electron's presentation adapter LUID by matching `target_gpu_device` (`pci:VVVV:DDDD`,
/// case-insensitive) against enumerated hardware DXGI adapters **only if** it uniquely matches
/// exactly one hardware adapter; otherwise falls back to `default_adapter_luid` (DXGI adapter 0).
pub(crate) fn resolve_target_adapter_luid(
    target_gpu_device: Option<&str>,
    adapters: &[HardwareAdapterInfo],
    default_adapter_luid: AdapterLuid,
) -> AdapterLuid {
    let Some((vendor_id, device_id)) = target_gpu_device.and_then(parse_pci_device_id) else {
        return default_adapter_luid;
    };
    let mut matched = None;
    for adapter in adapters {
        if adapter.is_hardware() && adapter.vendor_id == vendor_id && adapter.device_id == device_id
        {
            if matched.is_some() {
                // Ambiguous duplicate PCI vendor/device pair: fall back to adapter 0.
                return default_adapter_luid;
            }
            matched = Some(adapter.luid);
        }
    }
    matched.unwrap_or(default_adapter_luid)
}

/// Selected D3D11VA hardware decode adapter and Electron presentation adapter.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct DecodeAdapterPlan {
    pub decode_luid: AdapterLuid,
    pub present_luid: AdapterLuid,
}

impl DecodeAdapterPlan {
    pub(crate) const fn is_cross_adapter(self) -> bool {
        self.decode_luid.high != self.present_luid.high
            || self.decode_luid.low != self.present_luid.low
    }
}

/// Selects hardware decode and presentation adapters for a codec.
///
/// Prefers same-adapter zero-copy decoding on Electron's presentation GPU (Tier 0) when that
/// adapter supports `codec`; otherwise selects the remaining hardware adapter with the highest
/// `dedicated_video_memory` that supports `codec` (Tier 1B Optimus cross-adapter bridge).
pub(crate) fn select_decode_adapter_plan(
    adapters: &[HardwareAdapterInfo],
    target_gpu_device: Option<&str>,
    supports_codec: impl Fn(AdapterLuid) -> bool,
) -> Option<DecodeAdapterPlan> {
    let hardware: Vec<&HardwareAdapterInfo> = adapters
        .iter()
        .filter(|adapter| adapter.is_hardware())
        .collect();
    let default_luid = hardware.first()?.luid;
    let present_luid = resolve_target_adapter_luid(target_gpu_device, adapters, default_luid);
    if supports_codec(present_luid) {
        return Some(DecodeAdapterPlan {
            decode_luid: present_luid,
            present_luid,
        });
    }
    let mut remaining: Vec<&HardwareAdapterInfo> = hardware
        .into_iter()
        .filter(|adapter| adapter.luid != present_luid)
        .collect();
    remaining.sort_by_key(|adapter| std::cmp::Reverse(adapter.dedicated_video_memory));
    let decode = remaining
        .into_iter()
        .find(|adapter| supports_codec(adapter.luid))?;
    Some(DecodeAdapterPlan {
        decode_luid: decode.luid,
        present_luid,
    })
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
        os::windows::io::{AsHandle, AsRawHandle, BorrowedHandle, FromRawHandle, OwnedHandle},
        time::{Duration, Instant},
    };
    use tungstn_media::{ScreenShareSource, VideoResolution};
    use windows::{
        Win32::{
            Foundation::{HANDLE, HMODULE, HWND, RECT, S_FALSE, S_OK, WAIT_OBJECT_0, WAIT_TIMEOUT},
            Graphics::{
                Direct3D::{D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_UNKNOWN},
                Direct3D11::*,
                Dxgi::{
                    Common::*, CreateDXGIFactory1, DXGI_ADAPTER_DESC1, DXGI_ADAPTER_FLAG_SOFTWARE,
                    DXGI_ERROR_NOT_FOUND, IDXGIAdapter, IDXGIDevice, IDXGIFactory1,
                },
                Gdi::{HMONITOR, MONITOR_DEFAULTTONEAREST, MonitorFromWindow},
            },
            System::Threading::{CreateEventW, ResetEvent, WaitForSingleObject},
        },
        core::{GUID, Interface},
    };

    const D3D11_DECODER_PROFILE_AV1_VLD_PROFILE0: GUID =
        GUID::from_u128(0xb8be4ccb_cf53_46ba_8d59_d6b8a6da5d2a);
    const D3D11_DECODER_PROFILE_H264_VLD_NOFGT: GUID =
        GUID::from_u128(0x1b81be68_a0c7_11d3_b984_00c04f2e73c5);
    const D3D11_DECODER_PROFILE_HEVC_VLD_MAIN: GUID =
        GUID::from_u128(0x5b11d51b_2f4c_4452_bcc3_09f2a1160cc0);
    const D3D11_DECODER_PROFILE_VP9_VLD_PROFILE0: GUID =
        GUID::from_u128(0x463707f8_a1d0_4585_876d_83aa6d60b89e);

    fn d3d11va_profile_guid(codec: &str) -> Option<GUID> {
        match codec {
            "av1" => Some(D3D11_DECODER_PROFILE_AV1_VLD_PROFILE0),
            "h264" => Some(D3D11_DECODER_PROFILE_H264_VLD_NOFGT),
            "hevc" => Some(D3D11_DECODER_PROFILE_HEVC_VLD_MAIN),
            "vp9" => Some(D3D11_DECODER_PROFILE_VP9_VLD_PROFILE0),
            _ => None,
        }
    }

    fn video_device_supports_profile_nv12(
        video_device: &ID3D11VideoDevice,
        profiles: &[GUID],
        profile: GUID,
    ) -> Result<bool, WindowsVideoError> {
        if !profiles.contains(&profile) {
            return Ok(false);
        }
        // SAFETY: owned `ID3D11VideoDevice`; `profile` is a valid decoder profile GUID.
        let supported =
            unsafe { video_device.CheckVideoDecoderFormat(&profile, DXGI_FORMAT_NV12)? };
        Ok(supported.as_bool())
    }

    fn enumerate_decoder_profiles(
        video_device: &ID3D11VideoDevice,
    ) -> Result<Vec<GUID>, WindowsVideoError> {
        // SAFETY: owned `ID3D11VideoDevice`; read-only capability query bounded to 256 entries.
        let count = unsafe { video_device.GetVideoDecoderProfileCount() }.min(256);
        let mut profiles = Vec::with_capacity(count as usize);
        for index in 0..count {
            // SAFETY: `index < count` returned by `GetVideoDecoderProfileCount`.
            let guid = unsafe { video_device.GetVideoDecoderProfile(index)? };
            profiles.push(guid);
        }
        Ok(profiles)
    }

    /// Probes whether the hardware DXGI adapter identified by `luid` advertises D3D11VA NV12
    /// hardware decoding for `codec` (`"av1" | "h264" | "hevc" | "vp9"`).
    pub(crate) fn probe_d3d11va_decoder_support(
        luid: AdapterLuid,
        codec: &str,
    ) -> Result<bool, WindowsVideoError> {
        let Some(profile) = d3d11va_profile_guid(codec) else {
            return Ok(false);
        };
        let gpu = Gpu::new_for_luid(luid)?;
        let video_device: ID3D11VideoDevice = gpu.device.cast()?;
        let profiles = enumerate_decoder_profiles(&video_device)?;
        video_device_supports_profile_nv12(&video_device, &profiles, profile)
    }

    /// Probes all Tungstn-supported D3D11VA NV12 codecs on `luid` using a single D3D11 device.
    pub(crate) fn probe_d3d11va_supported_codecs(
        luid: AdapterLuid,
    ) -> Result<Vec<String>, WindowsVideoError> {
        let gpu = Gpu::new_for_luid(luid)?;
        let video_device: ID3D11VideoDevice = gpu.device.cast()?;
        let profiles = enumerate_decoder_profiles(&video_device)?;
        let mut supported = Vec::new();
        for (codec, profile) in [
            ("av1", D3D11_DECODER_PROFILE_AV1_VLD_PROFILE0),
            ("h264", D3D11_DECODER_PROFILE_H264_VLD_NOFGT),
            ("hevc", D3D11_DECODER_PROFILE_HEVC_VLD_MAIN),
            ("vp9", D3D11_DECODER_PROFILE_VP9_VLD_PROFILE0),
        ] {
            if video_device_supports_profile_nv12(&video_device, &profiles, profile)
                .unwrap_or(false)
            {
                supported.push(codec.to_owned());
            }
        }
        Ok(supported)
    }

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

    /// Interrupt-driven D3D11.4 GPU fence waiter (zero CPU polling, zero 15.6 ms Windows timer
    /// quantization). Maintains two manual-reset Win32 events indexed by `target & 1` so up to
    /// two consecutive in-flight fences on the same GPU can each be awaited independently without
    /// clobbering each other's readiness. Field order ensures child `fence` releases before
    /// `context4`.
    struct FenceWait {
        fence: ID3D11Fence,
        context4: ID3D11DeviceContext4,
        events: [OwnedHandle; 2],
        value: Cell<u64>,
    }

    impl FenceWait {
        fn try_new(device: &ID3D11Device, context: &ID3D11DeviceContext) -> Option<Self> {
            let device5: ID3D11Device5 = device.cast().ok()?;
            let context4: ID3D11DeviceContext4 = context.cast().ok()?;
            let mut fence: Option<ID3D11Fence> = None;
            // SAFETY: owned D3D11.4 device creating a private non-shared fence initialized to 0.
            unsafe {
                device5
                    .CreateFence(0, D3D11_FENCE_FLAG_NONE, &mut fence)
                    .ok()?;
            }
            let fence = fence?;
            let create_event = || -> Option<OwnedHandle> {
                // SAFETY: creates a private manual-reset Win32 event handle owned by `OwnedHandle`.
                let raw = unsafe { CreateEventW(None, true, false, None).ok()? };
                if raw.is_invalid() {
                    return None;
                }
                // SAFETY: `raw` is a freshly created valid Win32 event handle.
                Some(unsafe { OwnedHandle::from_raw_handle(raw.0) })
            };
            let events = [create_event()?, create_event()?];
            Some(Self {
                fence,
                context4,
                events,
                value: Cell::new(0),
            })
        }

        fn begin(&self, context: &ID3D11DeviceContext) -> Result<u64, WindowsVideoError> {
            let next = self.value.get().wrapping_add(1).max(1);
            self.value.set(next);
            let event = HANDLE(self.events[(next as usize) & 1].as_raw_handle());
            // SAFETY: serialized immediate context; `ResetEvent` clears this parity slot's prior
            // signal before `Signal` + `SetEventOnCompletion` arms it for `next`.
            unsafe {
                let _ = ResetEvent(event);
                self.context4.Signal(&self.fence, next)?;
                context.Flush();
                self.fence.SetEventOnCompletion(next, event)?;
            }
            Ok(next)
        }

        fn is_complete(&self, target: u64) -> bool {
            // SAFETY: `self.fence` is a live owned `ID3D11Fence`.
            unsafe { self.fence.GetCompletedValue() >= target }
        }

        fn wait_target(&self, target: u64) -> Result<(), WindowsVideoError> {
            if self.is_complete(target) {
                return Ok(());
            }
            let event = HANDLE(self.events[(target as usize) & 1].as_raw_handle());
            // SAFETY: `event` was armed via `SetEventOnCompletion(target, event)` in `begin()`.
            let status = unsafe { WaitForSingleObject(event, 250) };
            if status == WAIT_OBJECT_0 {
                return Ok(());
            }
            if status == WAIT_TIMEOUT {
                return Err(WindowsVideoError::Timeout);
            }
            Err(WindowsVideoError::EncoderUnavailable)
        }

        fn event_handle(&self, target: u64) -> BorrowedHandle<'_> {
            self.events[(target as usize) & 1].as_handle()
        }
    }

    pub(crate) struct Gpu {
        // Drop child query/fence objects BEFORE `context` and `device`.
        fence_wait: Option<FenceWait>,
        event_query: RefCell<Option<ID3D11Query>>,
        pub device: ID3D11Device,
        pub context: ID3D11DeviceContext,
        pub luid: String,
        luid_raw: AdapterLuid,
        vendor_id: u32,
        description: String,
    }

    impl Gpu {
        /// Opens a D3D11 hardware device on the default system adapter (adapter 0).
        ///
        /// Preserved intact for `WindowsDecoder` and Media Foundation MFT paths.
        pub(crate) fn new() -> Result<Self, WindowsVideoError> {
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
        pub(crate) fn new_for_luid(target_luid: AdapterLuid) -> Result<Self, WindowsVideoError> {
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
            let fence_wait = FenceWait::try_new(&device, &context);
            Ok(Self {
                fence_wait,
                event_query: RefCell::new(None),
                device,
                context,
                luid,
                luid_raw,
                vendor_id: desc.VendorId,
                description,
            })
        }

        pub(crate) fn vendor_id(&self) -> u32 {
            self.vendor_id
        }

        pub(crate) fn luid_raw(&self) -> AdapterLuid {
            self.luid_raw
        }

        pub(crate) fn description(&self) -> &str {
            &self.description
        }

        /// Queries `ID3D11Device::GetDeviceRemovedReason` for mid-stream TDR diagnostics.
        pub(crate) fn device_removed_reason(&self) -> windows::core::Result<()> {
            // SAFETY: owned ID3D11Device; read-only status query.
            unsafe { self.device.GetDeviceRemovedReason() }
        }

        pub(crate) fn texture(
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
        pub(crate) fn create_event_query(&self) -> Result<ID3D11Query, WindowsVideoError> {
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
        pub(crate) fn poll_event_query(
            &self,
            query: &ID3D11Query,
        ) -> Result<bool, WindowsVideoError> {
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

        /// Signals a D3D11.4 completion fence on the immediate context without blocking, arming
        /// [`Self::fence_event`] for asynchronous completion. Returns `None` on legacy WDDM 1.x
        /// devices without `ID3D11Fence`.
        pub(crate) fn begin_fence(&self) -> Result<Option<u64>, WindowsVideoError> {
            match &self.fence_wait {
                Some(fence_wait) => Ok(Some(fence_wait.begin(&self.context)?)),
                None => Ok(None),
            }
        }

        pub(crate) fn is_fence_complete(&self, target: u64) -> bool {
            self.fence_wait
                .as_ref()
                .is_none_or(|fence_wait| fence_wait.is_complete(target))
        }

        pub(crate) fn wait_fence(&self, target: u64) -> Result<(), WindowsVideoError> {
            if let Some(fence_wait) = &self.fence_wait {
                return fence_wait.wait_target(target);
            }
            Ok(())
        }

        pub(crate) fn fence_event(&self, target: u64) -> Option<BorrowedHandle<'_>> {
            self.fence_wait
                .as_ref()
                .map(|fence_wait| fence_wait.event_handle(target))
        }

        pub(crate) fn wait(&self) -> Result<(), WindowsVideoError> {
            if let Some(target) = self.begin_fence()? {
                return self.wait_fence(target);
            }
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
            let started = Instant::now();
            let spin_until = started + Duration::from_millis(2);
            let deadline = started + Duration::from_millis(250);
            loop {
                if self.poll_event_query(&query)? {
                    *self.event_query.borrow_mut() = Some(query);
                    return Ok(());
                }
                let now = Instant::now();
                if now >= deadline {
                    // Leave event_query empty so an unfinished query is never reused.
                    return Err(WindowsVideoError::Timeout);
                }
                if now < spin_until {
                    std::thread::yield_now();
                } else {
                    std::thread::sleep(Duration::from_millis(1));
                }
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
            let input_rect = RECT {
                left: 0,
                top: 0,
                right: input_size.width() as i32,
                bottom: input_size.height() as i32,
            };
            Self::new_with_source_rect(gpu, input_size, input_rect, output_size)
        }

        pub(crate) fn new_with_source_rect(
            gpu: &Gpu,
            input_size: VideoResolution,
            source_rect: RECT,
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
                    Some(&source_rect),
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

        pub(crate) fn blit(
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
        pub(crate) fn new(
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
        pub(crate) fn convert(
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

        pub(crate) fn blit(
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

    #[test]
    fn select_decode_adapter_plan_prefers_same_adapter_and_falls_back_to_optimus_dgpu() {
        let mut amd_igpu = adapter(1, 0x1002, 1, 0, "AMD Radeon(TM) Graphics");
        amd_igpu.device_id = 0x1638;
        let mut intel_igpu = adapter(2, 0x8086, 2, 0, "Intel Iris Xe");
        intel_igpu.device_id = 0x9a49;
        let mut rtx_3060 = adapter(3, NVIDIA_VENDOR_ID, 6, 0, "NVIDIA GeForce RTX 3060 Laptop");
        rtx_3060.device_id = 0x2520;
        let ms_sw = adapter(
            4,
            MICROSOFT_VENDOR_ID,
            0,
            DXGI_ADAPTER_FLAG_SOFTWARE_BIT,
            "Microsoft Basic Render Driver",
        );
        let adapters = vec![
            ms_sw.clone(),
            amd_igpu.clone(),
            intel_igpu.clone(),
            rtx_3060.clone(),
        ];

        // Tier 0: Electron on AMD iGPU, codec (e.g. H.264) supported on AMD -> same adapter.
        let same = select_decode_adapter_plan(&adapters, Some("pci:1002:1638"), |luid| {
            luid == amd_igpu.luid || luid == rtx_3060.luid
        })
        .expect("Tier 0 plan");
        assert_eq!(
            same,
            DecodeAdapterPlan {
                decode_luid: amd_igpu.luid,
                present_luid: amd_igpu.luid,
            }
        );
        assert!(!same.is_cross_adapter());

        // Tier 1B Optimus: Electron on AMD iGPU, AV1 supported on both Intel (2 GB) and RTX 3060 (6 GB).
        // Must pick RTX 3060 (highest dedicated VRAM) for decode and AMD iGPU for present.
        let optimus = select_decode_adapter_plan(&adapters, Some("pci:1002:1638"), |luid| {
            luid == intel_igpu.luid || luid == rtx_3060.luid
        })
        .expect("Optimus plan");
        assert_eq!(
            optimus,
            DecodeAdapterPlan {
                decode_luid: rtx_3060.luid,
                present_luid: amd_igpu.luid,
            }
        );
        assert!(optimus.is_cross_adapter());

        // Default adapter fallback when target_gpu_device is absent -> first hardware adapter (AMD, skipping ms_sw).
        let default_present =
            select_decode_adapter_plan(&adapters, None, |luid| luid == rtx_3060.luid)
                .expect("default fallback plan");
        assert_eq!(default_present.present_luid, amd_igpu.luid);
        assert_eq!(default_present.decode_luid, rtx_3060.luid);
        assert!(default_present.is_cross_adapter());

        // MUXed / dGPU Electron: target is RTX 3060 and RTX 3060 supports AV1 -> Tier 0 same adapter.
        let dgpu = select_decode_adapter_plan(&adapters, Some("PCI:10DE:2520"), |luid| {
            luid == rtx_3060.luid
        })
        .expect("dGPU Tier 0 plan");
        assert_eq!(dgpu.decode_luid, rtx_3060.luid);
        assert_eq!(dgpu.present_luid, rtx_3060.luid);
        assert!(!dgpu.is_cross_adapter());

        // No hardware adapter supports the codec -> None.
        assert_eq!(select_decode_adapter_plan(&adapters, None, |_| false), None);

        // Software-only adapter list -> None.
        assert_eq!(select_decode_adapter_plan(&[ms_sw], None, |_| true), None);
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

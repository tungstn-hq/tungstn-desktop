//! Per-monitor DXGI + DisplayConfig (CCD) color mode detection and classification.
//!
//! Distinguishes SDR, Windows 11 ACM / Wide-Color SDR (`scRGB` FP16 without HDR headroom),
//! and HDR (`scRGB` FP16 with DisplayConfig SDR white level + peak luminance), failing closed
//! on unrecognized color spaces.

use crate::WindowsVideoError;

pub(crate) const DXGI_CS_RGB_FULL_G22_NONE_P709: i32 = 0;
pub(crate) const DXGI_CS_RGB_FULL_G10_NONE_P709: i32 = 1;
pub(crate) const DXGI_CS_RGB_FULL_G2084_NONE_P2020: i32 = 12;

pub(crate) const ADVANCED_COLOR_MODE_SDR: u32 = 0;
pub(crate) const ADVANCED_COLOR_MODE_WCG: u32 = 1;
pub(crate) const ADVANCED_COLOR_MODE_HDR: u32 = 2;

pub(crate) const DEFAULT_SDR_WHITE_LEVEL_MILLI: u32 = 2_500;
pub(crate) const MIN_SDR_WHITE_LEVEL_MILLI: u32 = 1_000;
pub(crate) const MAX_SDR_WHITE_LEVEL_MILLI: u32 = 12_500;

pub(crate) const DEFAULT_MAX_LUMINANCE_NITS: u32 = 1_000;
pub(crate) const MIN_MAX_LUMINANCE_NITS: u32 = 80;
pub(crate) const MAX_MAX_LUMINANCE_NITS: u32 = 10_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DisplayColorMode {
    Sdr,
    WideColorSdr,
    Hdr {
        sdr_white_level_milli: u32,
        max_luminance_nits: u32,
    },
}

impl DisplayColorMode {
    pub(crate) const fn uses_fp16(self) -> bool {
        matches!(self, Self::WideColorSdr | Self::Hdr { .. })
    }

    pub(crate) const fn is_hdr(self) -> bool {
        matches!(self, Self::Hdr { .. })
    }

    #[cfg(target_os = "windows")]
    pub(crate) const fn expected_dxgi_format(
        self,
    ) -> windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT {
        use windows::Win32::Graphics::Dxgi::Common::{
            DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_R16G16B16A16_FLOAT,
        };
        if self.uses_fp16() {
            DXGI_FORMAT_R16G16B16A16_FLOAT
        } else {
            DXGI_FORMAT_B8G8R8A8_UNORM
        }
    }

    #[cfg(target_os = "windows")]
    pub(crate) const fn wgc_pixel_format(self) -> windows::Graphics::DirectX::DirectXPixelFormat {
        use windows::Graphics::DirectX::DirectXPixelFormat;
        if self.uses_fp16() {
            DirectXPixelFormat::R16G16B16A16Float
        } else {
            DirectXPixelFormat::B8G8R8A8UIntNormalized
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct DisplayColorSignals {
    pub dxgi_color_space: i32,
    /// `activeColorMode` from `DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO_2` (Win11 24H2+).
    pub active_color_mode: Option<u32>,
    /// `advancedColorEnabled` (v1) or `advancedColorActive` (v2).
    pub advanced_color_enabled: bool,
    /// Legacy `wideColorEnforced` bit; intentionally ignored when `G22_NONE_P709` + SDR/None.
    pub wide_color_enforced: bool,
    /// `advancedColorSupported` capability bit; never implies HDR/WCG is active.
    pub advanced_color_supported: bool,
    /// Raw `SDRWhiteLevel` from `DISPLAYCONFIG_SDR_WHITE_LEVEL` (1000 = 80 nits).
    pub sdr_white_level_milli: Option<u32>,
    /// `DXGI_OUTPUT_DESC1::MaxLuminance` in nits.
    pub max_luminance_nits: f32,
}

pub(crate) fn clamp_sdr_white_level_milli(raw: Option<u32>) -> u32 {
    raw.map_or(DEFAULT_SDR_WHITE_LEVEL_MILLI, |level| {
        level.clamp(MIN_SDR_WHITE_LEVEL_MILLI, MAX_SDR_WHITE_LEVEL_MILLI)
    })
}

pub(crate) fn sanitize_max_luminance_nits(raw: f32) -> u32 {
    if !raw.is_finite() || raw <= 0.0 {
        return DEFAULT_MAX_LUMINANCE_NITS;
    }
    raw.clamp(MIN_MAX_LUMINANCE_NITS as f32, MAX_MAX_LUMINANCE_NITS as f32)
        .round() as u32
}

pub(crate) fn classify_display_color(
    signals: DisplayColorSignals,
) -> Result<DisplayColorMode, WindowsVideoError> {
    let _ = (
        signals.wide_color_enforced,
        signals.advanced_color_supported,
    );

    if signals.active_color_mode == Some(ADVANCED_COLOR_MODE_HDR)
        || signals.dxgi_color_space == DXGI_CS_RGB_FULL_G2084_NONE_P2020
    {
        return Ok(DisplayColorMode::Hdr {
            sdr_white_level_milli: clamp_sdr_white_level_milli(signals.sdr_white_level_milli),
            max_luminance_nits: sanitize_max_luminance_nits(signals.max_luminance_nits),
        });
    }

    // Fail closed on any unrecognized future DXGI color space when activeColorMode != HDR.
    if !matches!(
        signals.dxgi_color_space,
        DXGI_CS_RGB_FULL_G22_NONE_P709 | DXGI_CS_RGB_FULL_G10_NONE_P709
    ) {
        return Err(WindowsVideoError::UnsupportedHdr);
    }

    if signals.active_color_mode == Some(ADVANCED_COLOR_MODE_WCG)
        || (signals.active_color_mode.is_none()
            && signals.dxgi_color_space == DXGI_CS_RGB_FULL_G10_NONE_P709
            && signals.advanced_color_enabled)
    {
        return Ok(DisplayColorMode::WideColorSdr);
    }

    if signals.dxgi_color_space == DXGI_CS_RGB_FULL_G22_NONE_P709
        && matches!(
            signals.active_color_mode,
            None | Some(ADVANCED_COLOR_MODE_SDR)
        )
    {
        return Ok(DisplayColorMode::Sdr);
    }

    Err(WindowsVideoError::UnsupportedHdr)
}

#[cfg(not(target_os = "windows"))]
#[repr(C)]
#[derive(Clone, Copy)]
struct DisplayConfigDeviceInfoHeaderLayout {
    r#type: i32,
    size: u32,
    adapter_id_low: u32,
    adapter_id_high: i32,
    id: u32,
}

#[cfg(target_os = "windows")]
type DisplayConfigDeviceInfoHeaderLayout =
    windows::Win32::Devices::Display::DISPLAYCONFIG_DEVICE_INFO_HEADER;

/// Matches Win11 24H2 `DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO_2` (`wingdi.h`, type = 15),
/// which is not yet present in `windows 0.62.2` metadata.
#[repr(C)]
#[derive(Clone, Copy)]
struct DisplayConfigGetAdvancedColorInfo2 {
    header: DisplayConfigDeviceInfoHeaderLayout,
    value: u32,
    color_encoding: i32,
    bits_per_color_channel: u32,
    active_color_mode: u32,
}

const _: () = assert!(size_of::<DisplayConfigDeviceInfoHeaderLayout>() == 20);
const _: () = assert!(size_of::<DisplayConfigGetAdvancedColorInfo2>() == 36);

#[cfg(target_os = "windows")]
pub(crate) use win32::DisplayColorResolver;

#[cfg(target_os = "windows")]
mod win32 {
    #![allow(
        unsafe_code,
        reason = "audited DXGI output enumeration and DisplayConfig (CCD) Win32 queries"
    )]

    use super::{
        ADVANCED_COLOR_MODE_HDR, DXGI_CS_RGB_FULL_G10_NONE_P709, DXGI_CS_RGB_FULL_G22_NONE_P709,
        DXGI_CS_RGB_FULL_G2084_NONE_P2020, DisplayColorGetInfo, DisplayColorMode,
        DisplayColorSignals, DisplayConfigGetAdvancedColorInfo2, classify_display_color,
    };
    use crate::{WindowsVideoError, sources};
    use tungstn_media::ScreenShareSource;
    use windows::{
        Win32::{
            Devices::Display::{
                DISPLAYCONFIG_DEVICE_INFO_GET_ADVANCED_COLOR_INFO,
                DISPLAYCONFIG_DEVICE_INFO_GET_SDR_WHITE_LEVEL,
                DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME, DISPLAYCONFIG_DEVICE_INFO_HEADER,
                DISPLAYCONFIG_DEVICE_INFO_TYPE, DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO,
                DISPLAYCONFIG_MODE_INFO, DISPLAYCONFIG_PATH_INFO, DISPLAYCONFIG_SDR_WHITE_LEVEL,
                DISPLAYCONFIG_SOURCE_DEVICE_NAME, DisplayConfigGetDeviceInfo,
                GetDisplayConfigBufferSizes, QDC_ONLY_ACTIVE_PATHS, QueryDisplayConfig,
            },
            Foundation::{ERROR_INSUFFICIENT_BUFFER, ERROR_SUCCESS, HWND, LUID},
            Graphics::{
                Dxgi::{
                    Common::{
                        DXGI_COLOR_SPACE_RGB_FULL_G10_NONE_P709,
                        DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
                        DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020,
                    },
                    CreateDXGIFactory1, DXGI_ERROR_NOT_FOUND, DXGI_OUTPUT_DESC1, IDXGIFactory1,
                    IDXGIOutput6,
                },
                Gdi::{HMONITOR, MONITOR_DEFAULTTONEAREST, MonitorFromWindow},
            },
        },
        core::Interface,
    };

    const DISPLAYCONFIG_DEVICE_INFO_GET_ADVANCED_COLOR_INFO_2: DISPLAYCONFIG_DEVICE_INFO_TYPE =
        DISPLAYCONFIG_DEVICE_INFO_TYPE(15);
    const MAX_CCD_RETRIES: usize = 4;
    const MAX_CCD_PATHS: u32 = 256;
    const MAX_CCD_MODES: u32 = 512;

    const _: () =
        assert!(DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709.0 == DXGI_CS_RGB_FULL_G22_NONE_P709);
    const _: () =
        assert!(DXGI_COLOR_SPACE_RGB_FULL_G10_NONE_P709.0 == DXGI_CS_RGB_FULL_G10_NONE_P709);
    const _: () =
        assert!(DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020.0 == DXGI_CS_RGB_FULL_G2084_NONE_P2020);

    #[derive(Clone, Copy)]
    struct CcdTarget {
        adapter_id: LUID,
        target_id: u32,
    }

    pub(crate) struct DisplayColorResolver {
        factory: IDXGIFactory1,
    }

    impl DisplayColorResolver {
        pub(crate) fn new() -> Result<Self, WindowsVideoError> {
            // SAFETY: CreateDXGIFactory1 returns an owned IDXGIFactory1 COM reference.
            let factory: IDXGIFactory1 = unsafe { CreateDXGIFactory1()? };
            Ok(Self { factory })
        }

        pub(crate) fn is_current(&self) -> bool {
            // SAFETY: owned COM factory; IsCurrent is a read-only topology freshness check.
            unsafe { self.factory.IsCurrent() }.as_bool()
        }

        pub(crate) fn query(
            &mut self,
            source: ScreenShareSource,
        ) -> Result<Option<DisplayColorMode>, WindowsVideoError> {
            if !self.is_current() {
                // SAFETY: recreates an owned factory when DXGI signals a topology/modeset change.
                self.factory = unsafe { CreateDXGIFactory1()? };
            }
            let Some(hmonitor) = resolve_hmonitor(source)? else {
                return Ok(None);
            };
            let gdi_name = sources::monitor_name(hmonitor).map(|(name, _)| name);
            let Some(desc) = find_dxgi_output(&self.factory, hmonitor, gdi_name.as_deref())? else {
                return Ok(None);
            };

            let device_name = gdi_name.unwrap_or_else(|| decode_wide_z(&desc.DeviceName));
            let ccd_target = find_ccd_target(&device_name);
            let advanced = ccd_target
                .and_then(query_advanced_color_info)
                .unwrap_or_default();

            let will_be_hdr = advanced.active_color_mode == Some(ADVANCED_COLOR_MODE_HDR)
                || desc.ColorSpace == DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020;

            let sdr_white_level_milli = if will_be_hdr {
                query_hdr_sdr_white_level(ccd_target, &device_name)
            } else {
                None
            };

            let mode = classify_display_color(DisplayColorSignals {
                dxgi_color_space: desc.ColorSpace.0,
                active_color_mode: advanced.active_color_mode,
                advanced_color_enabled: advanced.advanced_color_enabled,
                wide_color_enforced: advanced.wide_color_enforced,
                advanced_color_supported: advanced.advanced_color_supported,
                sdr_white_level_milli,
                max_luminance_nits: desc.MaxLuminance,
            })?;
            Ok(Some(mode))
        }
    }

    fn resolve_hmonitor(source: ScreenShareSource) -> Result<Option<HMONITOR>, WindowsVideoError> {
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

    fn find_dxgi_output(
        factory: &IDXGIFactory1,
        hmonitor: HMONITOR,
        gdi_name: Option<&str>,
    ) -> Result<Option<DXGI_OUTPUT_DESC1>, WindowsVideoError> {
        let mut fallback: Option<DXGI_OUTPUT_DESC1> = None;
        for adapter_index in 0..64 {
            // SAFETY: bounded DXGI adapter enumeration returning owned COM references.
            let adapter = match unsafe { factory.EnumAdapters1(adapter_index) } {
                Ok(adapter) => adapter,
                Err(error) if error.code() == DXGI_ERROR_NOT_FOUND => break,
                Err(error) => return Err(error.into()),
            };
            for output_index in 0..64 {
                // SAFETY: bounded DXGI output enumeration returning owned COM references.
                let output = match unsafe { adapter.EnumOutputs(output_index) } {
                    Ok(output) => output,
                    Err(error) if error.code() == DXGI_ERROR_NOT_FOUND => break,
                    Err(error) => return Err(error.into()),
                };
                let output6: IDXGIOutput6 = output.cast()?;
                // SAFETY: owned IDXGIOutput6; GetDesc1 copies scalar fields into an owned struct.
                let desc = unsafe { output6.GetDesc1()? };
                if !desc.AttachedToDesktop.as_bool() {
                    continue;
                }
                if desc.Monitor == hmonitor {
                    return Ok(Some(desc));
                }
                if fallback.is_none()
                    && let Some(expected_name) = gdi_name
                    && decode_wide_z(&desc.DeviceName) == expected_name
                {
                    fallback = Some(desc);
                }
            }
        }
        Ok(fallback)
    }

    fn find_ccd_target(device_name: &str) -> Option<CcdTarget> {
        if device_name.is_empty() {
            return None;
        }
        let paths = query_active_ccd_paths()?;
        let mut fallback: Option<CcdTarget> = None;
        for path in paths {
            let mut source_name = DISPLAYCONFIG_SOURCE_DEVICE_NAME {
                header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
                    r#type: DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME,
                    size: size_of::<DISPLAYCONFIG_SOURCE_DEVICE_NAME>() as u32,
                    adapterId: path.sourceInfo.adapterId,
                    id: path.sourceInfo.id,
                },
                viewGdiDeviceName: [0; 32],
            };
            // SAFETY: header.size matches DISPLAYCONFIG_SOURCE_DEVICE_NAME and struct stays live.
            let status = unsafe { DisplayConfigGetDeviceInfo(&mut source_name.header) };
            if status != ERROR_SUCCESS.0 as i32 {
                continue;
            }
            if decode_wide_z(&source_name.viewGdiDeviceName) != device_name {
                continue;
            }
            let target = CcdTarget {
                adapter_id: path.targetInfo.adapterId,
                target_id: path.targetInfo.id,
            };
            if path.targetInfo.targetAvailable.as_bool() {
                return Some(target);
            }
            if fallback.is_none() {
                fallback = Some(target);
            }
        }
        fallback
    }

    fn query_active_ccd_paths() -> Option<Vec<DISPLAYCONFIG_PATH_INFO>> {
        for _ in 0..MAX_CCD_RETRIES {
            let mut path_count = 0_u32;
            let mut mode_count = 0_u32;
            // SAFETY: valid writable scalar output pointers.
            let size_status = unsafe {
                GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &mut path_count, &mut mode_count)
            };
            if size_status != ERROR_SUCCESS {
                tracing::warn!(status = size_status.0, "GetDisplayConfigBufferSizes failed");
                return None;
            }
            if path_count == 0 || path_count > MAX_CCD_PATHS || mode_count > MAX_CCD_MODES {
                tracing::warn!(
                    path_count,
                    mode_count,
                    "DisplayConfig buffer sizes out of bounds"
                );
                return None;
            }
            let mut paths = vec![DISPLAYCONFIG_PATH_INFO::default(); path_count as usize];
            let mut modes = vec![DISPLAYCONFIG_MODE_INFO::default(); mode_count as usize];
            // SAFETY: paths and modes buffers have exact lengths matching path_count and mode_count.
            let query_status = unsafe {
                QueryDisplayConfig(
                    QDC_ONLY_ACTIVE_PATHS,
                    &mut path_count,
                    paths.as_mut_ptr(),
                    &mut mode_count,
                    modes.as_mut_ptr(),
                    None,
                )
            };
            if query_status == ERROR_INSUFFICIENT_BUFFER {
                continue;
            }
            if query_status != ERROR_SUCCESS {
                tracing::warn!(status = query_status.0, "QueryDisplayConfig failed");
                return None;
            }
            paths.truncate(path_count as usize);
            return Some(paths);
        }
        tracing::warn!("QueryDisplayConfig exceeded retry budget");
        None
    }

    fn query_advanced_color_info(target: CcdTarget) -> Option<DisplayColorGetInfo> {
        let mut info2 = DisplayConfigGetAdvancedColorInfo2 {
            header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
                r#type: DISPLAYCONFIG_DEVICE_INFO_GET_ADVANCED_COLOR_INFO_2,
                size: size_of::<DisplayConfigGetAdvancedColorInfo2>() as u32,
                adapterId: target.adapter_id,
                id: target.target_id,
            },
            value: 0,
            color_encoding: 0,
            bits_per_color_channel: 0,
            active_color_mode: 0,
        };
        // SAFETY: info2 is #[repr(C)] with exact 36-byte layout and header.size == 36.
        let status2 = unsafe { DisplayConfigGetDeviceInfo(&mut info2.header) };
        if status2 == ERROR_SUCCESS.0 as i32 {
            return Some(DisplayColorGetInfo {
                active_color_mode: Some(info2.active_color_mode),
                advanced_color_supported: (info2.value & 0x1) != 0,
                advanced_color_enabled: (info2.value & 0x2) != 0,
                wide_color_enforced: false,
            });
        }

        let mut info1 = DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO {
            header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
                r#type: DISPLAYCONFIG_DEVICE_INFO_GET_ADVANCED_COLOR_INFO,
                size: size_of::<DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO>() as u32,
                adapterId: target.adapter_id,
                id: target.target_id,
            },
            ..Default::default()
        };
        // SAFETY: header.size matches DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO.
        let status1 = unsafe { DisplayConfigGetDeviceInfo(&mut info1.header) };
        if status1 == ERROR_SUCCESS.0 as i32 {
            // SAFETY: `value` aliases the packed u32 bitfield populated by Win32.
            let bits = unsafe { info1.Anonymous.value };
            return Some(DisplayColorGetInfo {
                active_color_mode: None,
                advanced_color_supported: (bits & 0x1) != 0,
                advanced_color_enabled: (bits & 0x2) != 0,
                wide_color_enforced: (bits & 0x4) != 0,
            });
        }

        tracing::warn!(
            status2,
            status1,
            "DisplayConfig advanced color query failed"
        );
        None
    }

    fn query_hdr_sdr_white_level(target: Option<CcdTarget>, device_name: &str) -> Option<u32> {
        let Some(target) = target else {
            tracing::warn!(
                device_name,
                "DisplayConfig target unavailable for HDR SDR white level; falling back to 200 nits"
            );
            return None;
        };
        let mut request = DISPLAYCONFIG_SDR_WHITE_LEVEL {
            header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
                r#type: DISPLAYCONFIG_DEVICE_INFO_GET_SDR_WHITE_LEVEL,
                size: size_of::<DISPLAYCONFIG_SDR_WHITE_LEVEL>() as u32,
                adapterId: target.adapter_id,
                id: target.target_id,
            },
            SDRWhiteLevel: 0,
        };
        // SAFETY: header.size matches DISPLAYCONFIG_SDR_WHITE_LEVEL.
        let status = unsafe { DisplayConfigGetDeviceInfo(&mut request.header) };
        if status == ERROR_SUCCESS.0 as i32 {
            Some(request.SDRWhiteLevel)
        } else {
            tracing::warn!(
                status,
                device_name,
                "DISPLAYCONFIG_SDR_WHITE_LEVEL query failed; falling back to 200 nits"
            );
            None
        }
    }

    fn decode_wide_z(buffer: &[u16]) -> String {
        let len = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
        String::from_utf16_lossy(&buffer[..len])
    }
}

#[cfg(target_os = "windows")]
#[derive(Default)]
struct DisplayColorGetInfo {
    active_color_mode: Option<u32>,
    advanced_color_supported: bool,
    advanced_color_enabled: bool,
    wide_color_enforced: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base_signals() -> DisplayColorSignals {
        DisplayColorSignals {
            dxgi_color_space: DXGI_CS_RGB_FULL_G22_NONE_P709,
            active_color_mode: None,
            advanced_color_enabled: false,
            wide_color_enforced: false,
            advanced_color_supported: false,
            sdr_white_level_milli: None,
            max_luminance_nits: 1000.0,
        }
    }

    #[test]
    fn advanced_color_info_2_struct_layout_is_exactly_36_bytes() {
        assert_eq!(size_of::<DisplayConfigDeviceInfoHeaderLayout>(), 20);
        assert_eq!(size_of::<DisplayConfigGetAdvancedColorInfo2>(), 36);
        assert_eq!(align_of::<DisplayConfigGetAdvancedColorInfo2>(), 4);
    }

    #[test]
    fn classifies_hdr_from_active_color_mode_2_or_g2084() {
        let by_v2 = classify_display_color(DisplayColorSignals {
            dxgi_color_space: DXGI_CS_RGB_FULL_G10_NONE_P709,
            active_color_mode: Some(ADVANCED_COLOR_MODE_HDR),
            sdr_white_level_milli: Some(3_000),
            max_luminance_nits: 1_400.0,
            ..base_signals()
        })
        .expect("v2 HDR");
        assert_eq!(
            by_v2,
            DisplayColorMode::Hdr {
                sdr_white_level_milli: 3_000,
                max_luminance_nits: 1_400,
            }
        );
        assert!(by_v2.uses_fp16());
        assert!(by_v2.is_hdr());

        let by_dxgi_pq = classify_display_color(DisplayColorSignals {
            dxgi_color_space: DXGI_CS_RGB_FULL_G2084_NONE_P2020,
            active_color_mode: None,
            sdr_white_level_milli: None,
            max_luminance_nits: 600.4,
            ..base_signals()
        })
        .expect("G2084 HDR");
        assert_eq!(
            by_dxgi_pq,
            DisplayColorMode::Hdr {
                sdr_white_level_milli: DEFAULT_SDR_WHITE_LEVEL_MILLI,
                max_luminance_nits: 600,
            }
        );

        // activeColorMode == HDR takes precedence even on an unrecognized future DXGI color space.
        let future_hdr = classify_display_color(DisplayColorSignals {
            dxgi_color_space: 999,
            active_color_mode: Some(ADVANCED_COLOR_MODE_HDR),
            sdr_white_level_milli: Some(2_000),
            max_luminance_nits: 800.0,
            ..base_signals()
        })
        .expect("future HDR via v2 activeColorMode");
        assert_eq!(
            future_hdr,
            DisplayColorMode::Hdr {
                sdr_white_level_milli: 2_000,
                max_luminance_nits: 800,
            }
        );
    }

    #[test]
    fn classifies_wide_color_sdr_from_v2_wcg_or_legacy_g10_advanced_color() {
        let v2_wcg_g10 = classify_display_color(DisplayColorSignals {
            dxgi_color_space: DXGI_CS_RGB_FULL_G10_NONE_P709,
            active_color_mode: Some(ADVANCED_COLOR_MODE_WCG),
            ..base_signals()
        })
        .expect("v2 WCG G10");
        assert_eq!(v2_wcg_g10, DisplayColorMode::WideColorSdr);
        assert!(v2_wcg_g10.uses_fp16());
        assert!(!v2_wcg_g10.is_hdr());

        let v2_wcg_g22 = classify_display_color(DisplayColorSignals {
            dxgi_color_space: DXGI_CS_RGB_FULL_G22_NONE_P709,
            active_color_mode: Some(ADVANCED_COLOR_MODE_WCG),
            ..base_signals()
        })
        .expect("v2 WCG G22");
        assert_eq!(v2_wcg_g22, DisplayColorMode::WideColorSdr);

        let legacy_acm = classify_display_color(DisplayColorSignals {
            dxgi_color_space: DXGI_CS_RGB_FULL_G10_NONE_P709,
            active_color_mode: None,
            advanced_color_enabled: true,
            ..base_signals()
        })
        .expect("legacy G10 ACM");
        assert_eq!(legacy_acm, DisplayColorMode::WideColorSdr);
    }

    #[test]
    fn classifies_sdr_even_when_wide_color_enforced_or_advanced_color_supported() {
        for active_color_mode in [None, Some(ADVANCED_COLOR_MODE_SDR)] {
            let mode = classify_display_color(DisplayColorSignals {
                dxgi_color_space: DXGI_CS_RGB_FULL_G22_NONE_P709,
                active_color_mode,
                advanced_color_enabled: false,
                wide_color_enforced: true,
                advanced_color_supported: true,
                ..base_signals()
            })
            .expect("G22 P709 SDR");
            assert_eq!(mode, DisplayColorMode::Sdr);
            assert!(!mode.uses_fp16());
            assert!(!mode.is_hdr());
        }
    }

    #[test]
    fn fails_closed_on_unrecognized_color_space_or_contradictory_g10_state() {
        // Unrecognized future DXGI color space (e.g. G22_NONE_P2020 = 17 or unknown = 99)
        for cs in [17, 99, -1] {
            for active in [
                None,
                Some(ADVANCED_COLOR_MODE_SDR),
                Some(ADVANCED_COLOR_MODE_WCG),
            ] {
                assert_eq!(
                    classify_display_color(DisplayColorSignals {
                        dxgi_color_space: cs,
                        active_color_mode: active,
                        advanced_color_enabled: true,
                        ..base_signals()
                    }),
                    Err(WindowsVideoError::UnsupportedHdr)
                );
            }
        }

        // Unrecognized future activeColorMode value
        assert_eq!(
            classify_display_color(DisplayColorSignals {
                dxgi_color_space: DXGI_CS_RGB_FULL_G22_NONE_P709,
                active_color_mode: Some(3),
                ..base_signals()
            }),
            Err(WindowsVideoError::UnsupportedHdr)
        );

        // Linear G10 output without active WCG or HDR fails closed.
        assert_eq!(
            classify_display_color(DisplayColorSignals {
                dxgi_color_space: DXGI_CS_RGB_FULL_G10_NONE_P709,
                active_color_mode: None,
                advanced_color_enabled: false,
                ..base_signals()
            }),
            Err(WindowsVideoError::UnsupportedHdr)
        );
        assert_eq!(
            classify_display_color(DisplayColorSignals {
                dxgi_color_space: DXGI_CS_RGB_FULL_G10_NONE_P709,
                active_color_mode: Some(ADVANCED_COLOR_MODE_SDR),
                advanced_color_enabled: false,
                ..base_signals()
            }),
            Err(WindowsVideoError::UnsupportedHdr)
        );
    }

    #[test]
    fn clamps_sdr_white_level_and_sanitizes_max_luminance() {
        assert_eq!(clamp_sdr_white_level_milli(None), 2_500);
        assert_eq!(clamp_sdr_white_level_milli(Some(0)), 1_000);
        assert_eq!(clamp_sdr_white_level_milli(Some(500)), 1_000);
        assert_eq!(clamp_sdr_white_level_milli(Some(1_000)), 1_000);
        assert_eq!(clamp_sdr_white_level_milli(Some(3_000)), 3_000);
        assert_eq!(clamp_sdr_white_level_milli(Some(12_500)), 12_500);
        assert_eq!(clamp_sdr_white_level_milli(Some(99_999)), 12_500);

        assert_eq!(sanitize_max_luminance_nits(f32::NAN), 1_000);
        assert_eq!(sanitize_max_luminance_nits(f32::INFINITY), 1_000);
        assert_eq!(sanitize_max_luminance_nits(f32::NEG_INFINITY), 1_000);
        assert_eq!(sanitize_max_luminance_nits(0.0), 1_000);
        assert_eq!(sanitize_max_luminance_nits(-100.0), 1_000);
        assert_eq!(sanitize_max_luminance_nits(25.0), 80);
        assert_eq!(sanitize_max_luminance_nits(80.0), 80);
        assert_eq!(sanitize_max_luminance_nits(1_400.4), 1_400);
        assert_eq!(sanitize_max_luminance_nits(10_000.0), 10_000);
        assert_eq!(sanitize_max_luminance_nits(50_000.0), 10_000);
        assert_eq!(sanitize_max_luminance_nits(1e30), 10_000);
    }
}

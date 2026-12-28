//! Trusted native source inventory. No thumbnail capture or capture session during probing.
#![allow(
    unsafe_code,
    reason = "audited Win32 source enumeration and identity revalidation"
)]
use crate::WindowsVideoError;
use serde::Serialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::num::{NonZeroU32, NonZeroU64};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use tungstn_media::ScreenShareSource;
use windows::{
    Win32::{
        Foundation::{CloseHandle, FILETIME, HANDLE, HWND, LPARAM, RECT},
        Graphics::{
            Dwm::{DWMWA_CLOAKED, DwmGetWindowAttribute},
            Gdi::{
                DEVMODEW, DM_PELSHEIGHT, DM_PELSWIDTH, DM_POSITION, ENUM_CURRENT_SETTINGS,
                EnumDisplayMonitors, EnumDisplaySettingsW, GetMonitorInfoW, HDC, HMONITOR,
                MONITORINFO, MONITORINFOEXW,
            },
        },
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
                TH32CS_SNAPPROCESS,
            },
            Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
        },
        UI::WindowsAndMessaging::{
            EnumWindows, GWL_EXSTYLE, GetShellWindow, GetWindowLongW, GetWindowTextW,
            GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible, WS_EX_APPWINDOW,
            WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
        },
    },
    core::{BOOL, PCWSTR},
};

const MAX_DESCENDANT_PIDS: usize = 64;
const MAX_SNAPSHOT_PROCESSES: usize = 65_536;

#[derive(Serialize)]
pub struct Source {
    pub name: String,
    pub source: Identity,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_bounds: Option<DisplayBounds>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub descendant_pids: Vec<u32>,
}
/// Physical pixels, independent of the inventory worker's DPI awareness.
#[derive(Serialize)]
pub struct DisplayBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Identity {
    WindowsDisplay {
        monitor: String,
        device_name_hash: String,
    },
    WindowsWindow {
        window: String,
        owner_pid: u32,
        process_started: String,
    },
}

fn process_started(pid: u32) -> Option<NonZeroU64> {
    // SAFETY: Windows validates PID and access. This never opens a process for mutation.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let (mut created, mut exited, mut kernel, mut user) = (
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
    );
    // SAFETY: owned process handle and writable output structs; close exactly once below.
    let result =
        unsafe { GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) };
    // SAFETY: this function owns the successful OpenProcess result.
    unsafe {
        let _ = CloseHandle(handle);
    }
    result.ok()?;
    NonZeroU64::new((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
}
pub(crate) fn monitor_name(monitor: HMONITOR) -> Option<(String, u64)> {
    let mut info = MONITORINFOEXW {
        monitorInfo: MONITORINFO {
            cbSize: size_of::<MONITORINFOEXW>() as u32,
            ..Default::default()
        },
        ..Default::default()
    };
    // SAFETY: struct size identifies the larger MONITORINFOEXW layout to Win32.
    if !unsafe { GetMonitorInfoW(monitor, &mut info.monitorInfo) }.as_bool() {
        return None;
    }
    let name = String::from_utf16_lossy(
        &info.szDevice[..info.szDevice.iter().position(|&c| c == 0).unwrap_or(32)],
    );
    let hash = name
        .as_bytes()
        .iter()
        .fold(0xcbf29ce484222325_u64, |hash, byte| {
            (hash ^ u64::from(*byte)).wrapping_mul(0x100000001b3)
        });
    Some((name, hash))
}

fn display_bounds(name: &str) -> Option<DisplayBounds> {
    let name: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    let mut mode = DEVMODEW {
        dmSize: size_of::<DEVMODEW>() as u16,
        ..Default::default()
    };
    // SAFETY: the device name is NUL-terminated and mode is an initialized output buffer.
    // EnumDisplaySettings always returns physical pixels, without DPI virtualization.
    if !unsafe { EnumDisplaySettingsW(PCWSTR(name.as_ptr()), ENUM_CURRENT_SETTINGS, &mut mode) }
        .as_bool()
        || !mode
            .dmFields
            .contains(DM_POSITION | DM_PELSWIDTH | DM_PELSHEIGHT)
        || mode.dmPelsWidth == 0
        || mode.dmPelsHeight == 0
    {
        return None;
    }
    // SAFETY: a successful display-mode query with DM_POSITION populated this union arm.
    let position = unsafe { mode.Anonymous1.Anonymous2.dmPosition };
    Some(DisplayBounds {
        x: position.x,
        y: position.y,
        width: mode.dmPelsWidth,
        height: mode.dmPelsHeight,
    })
}

pub fn revalidate(source: ScreenShareSource) -> Result<(), WindowsVideoError> {
    let valid = match source {
        ScreenShareSource::WindowsDisplay {
            monitor,
            device_name_hash,
        } => {
            monitor.get() <= isize::MAX as u64
                && monitor_name(HMONITOR(monitor.get() as usize as *mut _))
                    .is_some_and(|(_, hash)| hash == device_name_hash)
        }
        ScreenShareSource::WindowsWindow {
            window,
            owner_pid,
            process_started: created,
        } => {
            if window.get() > isize::MAX as u64 {
                return Err(WindowsVideoError::SourceUnavailable);
            }
            let hwnd = HWND(window.get() as usize as *mut _);
            let mut pid = 0;
            // SAFETY: these APIs validate the opaque HWND without dereferencing it in Rust.
            (unsafe {
                IsWindow(Some(hwnd)).as_bool()
                    && GetWindowThreadProcessId(hwnd, Some(&mut pid)) != 0
            }) && pid == owner_pid.get()
                && process_started(pid) == Some(created)
        }
        _ => false,
    };
    if valid {
        Ok(())
    } else {
        Err(WindowsVideoError::SourceUnavailable)
    }
}

struct EnumWindowsContext<'a> {
    sources: &'a mut Vec<Source>,
    children_by_parent: &'a HashMap<u32, Vec<u32>>,
}

fn children_by_parent_snapshot() -> HashMap<u32, Vec<u32>> {
    // SAFETY: read-only ToolHelp process snapshot; handle validity is checked before transferring
    // ownership to OwnedHandle so it is closed exactly once on drop.
    let Ok(raw) = (unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else {
        return HashMap::new();
    };
    if raw.is_invalid() {
        return HashMap::new();
    }
    // SAFETY: `raw` is a valid, uniquely owned kernel snapshot handle returned by Win32.
    let owner = unsafe { OwnedHandle::from_raw_handle(raw.0) };
    let handle = HANDLE(owner.as_raw_handle());
    let mut entry = PROCESSENTRY32W {
        dwSize: size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    let mut children_by_parent: HashMap<u32, Vec<u32>> = HashMap::new();
    let mut count = 0_usize;
    // SAFETY: `handle` is live for this scope and `entry.dwSize` matches `PROCESSENTRY32W`.
    if unsafe { Process32FirstW(handle, &mut entry) }.is_ok() {
        loop {
            let pid = entry.th32ProcessID;
            let parent = entry.th32ParentProcessID;
            if pid != 0 && parent != 0 && pid != parent {
                children_by_parent.entry(parent).or_default().push(pid);
            }
            count += 1;
            if count >= MAX_SNAPSHOT_PROCESSES {
                break;
            }
            // SAFETY: bounded read-only iteration over the live snapshot handle.
            if unsafe { Process32NextW(handle, &mut entry) }.is_err() {
                break;
            }
        }
    }
    children_by_parent
}

fn collect_descendant_pids(
    root_pid: u32,
    children_by_parent: &HashMap<u32, Vec<u32>>,
    max_count: usize,
) -> Vec<u32> {
    if root_pid == 0 || max_count == 0 {
        return Vec::new();
    }
    let mut descendants = Vec::new();
    let mut visited = HashSet::from([root_pid]);
    let mut queue = VecDeque::from([root_pid]);
    while let Some(current) = queue.pop_front() {
        let Some(children) = children_by_parent.get(&current) else {
            continue;
        };
        for &child in children {
            if child == 0 || !visited.insert(child) {
                continue;
            }
            descendants.push(child);
            if descendants.len() >= max_count {
                return descendants;
            }
            queue.push_back(child);
        }
    }
    descendants
}

pub fn enumerate() -> Result<Vec<Source>, WindowsVideoError> {
    let mut sources = Vec::new();
    let children_by_parent = children_by_parent_snapshot();
    // SAFETY: callbacks are synchronous; pointers stay live and exclusively borrowed.
    unsafe {
        let _ = EnumDisplayMonitors(
            None,
            None,
            Some(monitor_callback),
            LPARAM((&mut sources as *mut Vec<Source>) as isize),
        );
        let mut context = EnumWindowsContext {
            sources: &mut sources,
            children_by_parent: &children_by_parent,
        };
        EnumWindows(
            Some(window_callback),
            LPARAM((&mut context as *mut EnumWindowsContext<'_>) as isize),
        )?;
    }
    Ok(sources)
}

pub(crate) fn require_interactive(source: ScreenShareSource) -> Result<(), WindowsVideoError> {
    use windows::Win32::{
        System::StationsAndDesktops::{
            CloseDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS, OpenInputDesktop,
        },
        UI::WindowsAndMessaging::IsIconic,
    };
    // SAFETY: queries desktop access; does not switch desktops or suppress capture exclusions.
    let desktop = unsafe { OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS) }
        .map_err(|_| WindowsVideoError::SourceUnavailable)?;
    // SAFETY: closes exactly the handle returned by OpenInputDesktop.
    unsafe {
        CloseDesktop(desktop)?;
    }
    if let ScreenShareSource::WindowsWindow { window, .. } = source {
        // SAFETY: source revalidated before this call; Win32 validates HWND again.
        if unsafe { IsIconic(HWND(window.get() as usize as *mut _)) }.as_bool() {
            return Err(WindowsVideoError::SourceUnavailable);
        }
    }
    Ok(())
}

pub(crate) fn monotonic_us() -> Result<u64, WindowsVideoError> {
    use std::sync::OnceLock;
    use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};
    static QPC_FREQUENCY: OnceLock<i64> = OnceLock::new();

    let frequency = if let Some(&cached) = QPC_FREQUENCY.get() {
        cached
    } else {
        let mut queried = 0_i64;
        // SAFETY: valid scalar output pointer; QPC frequency is fixed at boot.
        unsafe {
            QueryPerformanceFrequency(&mut queried)?;
        }
        if queried <= 0 {
            return Err(WindowsVideoError::InvalidConfiguration);
        }
        *QPC_FREQUENCY.get_or_init(|| queried)
    };

    let mut ticks = 0_i64;
    // SAFETY: valid scalar output pointer. WGC SystemRelativeTime uses the same QPC epoch.
    unsafe {
        QueryPerformanceCounter(&mut ticks)?;
    }
    if ticks < 0 {
        return Err(WindowsVideoError::InvalidConfiguration);
    }
    u64::try_from(ticks as u128 * 1_000_000 / frequency as u128)
        .map_err(|_| WindowsVideoError::InvalidConfiguration)
}
unsafe extern "system" fn monitor_callback(
    monitor: HMONITOR,
    _: HDC,
    _: *mut RECT,
    data: LPARAM,
) -> BOOL {
    // SAFETY: enumerate passes a live, exclusively borrowed Vec for the synchronous callback.
    let sources = unsafe { &mut *(data.0 as *mut Vec<Source>) };
    if sources.len() < 256
        && let Some((name, hash)) = monitor_name(monitor)
    {
        sources.push(Source {
            display_bounds: display_bounds(&name),
            name,
            source: Identity::WindowsDisplay {
                monitor: (monitor.0 as usize as u64).to_string(),
                device_name_hash: hash.to_string(),
            },
            descendant_pids: Vec::new(),
        });
    }
    true.into()
}
unsafe extern "system" fn window_callback(hwnd: HWND, data: LPARAM) -> BOOL {
    // SAFETY: enumerate passes a live, exclusively borrowed context for the synchronous callback.
    let context = unsafe { &mut *(data.0 as *mut EnumWindowsContext<'_>) };
    if context.sources.len() >= 256 || !is_picker_window(hwnd) {
        return true.into();
    }
    let mut title = [0_u16; 512];
    let mut pid = 0;
    // SAFETY: bounded output buffers and OS-provided HWND.
    let length = unsafe { GetWindowTextW(hwnd, &mut title) };
    // SAFETY: writable PID output; no platform pointer is dereferenced by Rust.
    unsafe {
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
    }
    if length > 0
        && let (Some(owner), Some(created)) = (NonZeroU32::new(pid), process_started(pid))
    {
        let descendant_pids =
            collect_descendant_pids(owner.get(), context.children_by_parent, MAX_DESCENDANT_PIDS);
        context.sources.push(Source {
            name: String::from_utf16_lossy(&title[..length as usize]),
            display_bounds: None,
            source: Identity::WindowsWindow {
                window: (hwnd.0 as usize as u64).to_string(),
                owner_pid: owner.get(),
                process_started: created.get().to_string(),
            },
            descendant_pids,
        });
    }
    true.into()
}

fn is_picker_window(hwnd: HWND) -> bool {
    // SAFETY: Win32 validates the enumerated HWND. These calls only inspect window state.
    let (visible, minimized, shell, style) = unsafe {
        (
            IsWindowVisible(hwnd).as_bool(),
            IsIconic(hwnd).as_bool(),
            GetShellWindow(),
            GetWindowLongW(hwnd, GWL_EXSTYLE) as u32,
        )
    };
    // WS_VISIBLE alone also includes desktop/shell and background utility surfaces.
    // Minimized windows are unavailable to this capture backend until restored.
    if !visible
        || minimized
        || hwnd == shell
        || (style & WS_EX_APPWINDOW.0 == 0
            && style & (WS_EX_TOOLWINDOW.0 | WS_EX_NOACTIVATE.0) != 0)
    {
        return false;
    }
    let mut cloaked = 0_u32;
    // SAFETY: the attribute requires a DWORD output, with its exact allocation size.
    let result = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            (&mut cloaked as *mut u32).cast(),
            size_of::<u32>() as u32,
        )
    };
    result.is_ok() && cloaked == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collects_multi_level_chromium_descendants_without_root() {
        let tree = HashMap::from([
            (100, vec![200, 201]),
            (200, vec![300, 301]),
            (301, vec![400]),
            (999, vec![1000]),
        ]);
        assert_eq!(
            collect_descendant_pids(100, &tree, MAX_DESCENDANT_PIDS),
            vec![200, 201, 300, 301, 400]
        );
    }

    #[test]
    fn protects_against_cycles_and_self_parents() {
        let cyclic = HashMap::from([(10, vec![10, 20]), (20, vec![30, 10]), (30, vec![20, 40])]);
        assert_eq!(
            collect_descendant_pids(10, &cyclic, MAX_DESCENDANT_PIDS),
            vec![20, 30, 40]
        );

        let self_only = HashMap::from([(7, vec![7, 0])]);
        assert!(collect_descendant_pids(7, &self_only, MAX_DESCENDANT_PIDS).is_empty());
    }

    #[test]
    fn handles_missing_root_and_enforces_cap() {
        let tree = HashMap::from([(1, vec![2, 3])]);
        assert!(collect_descendant_pids(42, &tree, MAX_DESCENDANT_PIDS).is_empty());
        assert!(collect_descendant_pids(0, &tree, MAX_DESCENDANT_PIDS).is_empty());

        let many: Vec<u32> = (2..=120).collect();
        let wide = HashMap::from([(1, many)]);
        let result = collect_descendant_pids(1, &wide, MAX_DESCENDANT_PIDS);
        assert_eq!(result.len(), MAX_DESCENDANT_PIDS);
        assert_eq!(result[0], 2);
        assert_eq!(result[MAX_DESCENDANT_PIDS - 1], 65);
    }
}

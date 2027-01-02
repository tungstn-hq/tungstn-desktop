#![allow(
    unsafe_code,
    reason = "audited COM initialization and kernel process identity queries"
)]
use crate::ScreenAudioError;
use std::{
    collections::HashMap,
    marker::PhantomData,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    rc::Rc,
};
use windows::{
    Wdk::System::SystemServices::RtlGetVersion,
    Win32::{
        Foundation::{FILETIME, HANDLE},
        System::{
            Com::{COINIT_MULTITHREADED, CoInitializeEx, CoUninitialize},
            Diagnostics::ToolHelp::*,
            SystemInformation::OSVERSIONINFOW,
            Threading::*,
        },
    },
};
pub(crate) struct Runtime(PhantomData<Rc<()>>);
impl Runtime {
    pub(crate) fn new() -> Result<Self, ScreenAudioError> {
        // SAFETY: one balanced MTA initialization on this capture/inventory thread.
        unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
        }
        Ok(Self(PhantomData))
    }
}
impl Drop for Runtime {
    fn drop(&mut self) {
        // SAFETY: matching successful initialization, after this thread's COM objects drop.
        unsafe {
            CoUninitialize();
        }
    }
}
pub(crate) fn supported() -> bool {
    let mut version = OSVERSIONINFOW {
        dwOSVersionInfoSize: std::mem::size_of::<OSVERSIONINFOW>() as u32,
        ..Default::default()
    };
    // SAFETY: exact initialized version structure, no manifest-dependent version lie.
    unsafe { RtlGetVersion(&mut version).0 >= 0 && version.dwBuildNumber >= 20348 }
}
pub(crate) fn processes() -> Result<HashMap<u32, u32>, ScreenAudioError> {
    // SAFETY: unique snapshot owner, initialized structure, bounded traversal.
    unsafe {
        let raw = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)?;
        let owner = OwnedHandle::from_raw_handle(raw.0);
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut parents = HashMap::new();
        if Process32FirstW(HANDLE(owner.as_raw_handle()), &mut entry).is_ok() {
            loop {
                parents.insert(entry.th32ProcessID, entry.th32ParentProcessID);
                if parents.len() >= 65536
                    || Process32NextW(HANDLE(owner.as_raw_handle()), &mut entry).is_err()
                {
                    break;
                }
            }
        }
        Ok(parents)
    }
}
pub(crate) fn in_tree(mut pid: u32, root: u32, parents: &HashMap<u32, u32>) -> bool {
    for _ in 0..128 {
        if pid == root {
            return true;
        }
        let Some(parent) = parents
            .get(&pid)
            .copied()
            .filter(|parent| *parent != pid && *parent != 0)
        else {
            return false;
        };
        pid = parent;
    }
    // Cycles/overlong lineage cannot safely establish exclusion.
    true
}

pub(crate) struct Process {
    pub handle: OwnedHandle,
    pub started: u64,
    pub name: String,
}
impl Process {
    pub(crate) fn open(pid: u32) -> Result<Self, ScreenAudioError> {
        // SAFETY: process queries use a real kernel handle and creation FILETIME,
        // preventing a reused PID from satisfying an old selection.
        unsafe {
            let raw = OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                false,
                pid,
            )?;
            let handle = OwnedHandle::from_raw_handle(raw.0);
            let (mut created, mut exit, mut kernel, mut user) = (
                FILETIME::default(),
                FILETIME::default(),
                FILETIME::default(),
                FILETIME::default(),
            );
            GetProcessTimes(
                HANDLE(handle.as_raw_handle()),
                &mut created,
                &mut exit,
                &mut kernel,
                &mut user,
            )?;
            let mut name = [0_u16; 2048];
            let mut length = name.len() as u32;
            QueryFullProcessImageNameW(
                HANDLE(handle.as_raw_handle()),
                PROCESS_NAME_WIN32,
                windows::core::PWSTR(name.as_mut_ptr()),
                &mut length,
            )?;
            let path = String::from_utf16_lossy(&name[..length as usize]);
            let name = std::path::Path::new(&path).file_stem().map_or_else(
                || "Application".into(),
                |v| v.to_string_lossy().into_owned(),
            );
            Ok(Self {
                handle,
                started: (u64::from(created.dwHighDateTime) << 32)
                    | u64::from(created.dwLowDateTime),
                name,
            })
        }
    }
    pub(crate) fn alive(&self) -> bool {
        // SAFETY: nonblocking wait on an owned process handle.
        unsafe {
            WaitForSingleObject(HANDLE(self.handle.as_raw_handle()), 0)
                == windows::Win32::Foundation::WAIT_TIMEOUT
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tree_checks_exclude_own_voice_children_and_ancestors() {
        let parents = HashMap::from([(1, 0), (2, 1), (3, 2), (4, 3), (5, 1)]);
        assert!(in_tree(4, 2, &parents));
        assert!(in_tree(2, 2, &parents));
        assert!(in_tree(2, 1, &parents));
        assert!(!in_tree(5, 2, &parents));
        assert!(!in_tree(2, 5, &parents));
        assert!(in_tree(10, 2, &HashMap::from([(10, 11), (11, 10)])));
    }
}

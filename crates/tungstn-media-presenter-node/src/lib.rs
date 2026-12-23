//! Electron-main native handle bridge for decoded presentation frames.
//!
//! This module intentionally owns no LiveKit, E2EE, codec, or subscription state.

#[cfg(target_os = "macos")]
mod macos;

#[cfg(target_os = "macos")]
pub use macos::MacosPresentationReceiver;

#[cfg(target_os = "linux")]
mod linux;

#[cfg(target_os = "linux")]
pub use linux::LinuxPresentationReceiver;

#[cfg(target_os = "windows")]
mod windows;

#[cfg(target_os = "windows")]
pub use windows::WindowsPresentationReceiver;

#[napi_derive::napi]
pub fn is_windows_presentation_supported() -> bool {
    cfg!(target_os = "windows")
}

#[napi_derive::napi]
pub fn is_linux_presentation_supported() -> bool {
    cfg!(target_os = "linux")
}

#[napi_derive::napi]
pub fn is_macos_presentation_supported() -> bool {
    cfg!(target_os = "macos")
}

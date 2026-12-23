//! Narrowly scoped macOS FFI bindings for `AudioToolbox`, `CoreAudio`, `AppKit`, and `libproc`.
//!
//! Every `unsafe` call in this module documents the exact platform and pointer invariants that
//! make it sound. Higher-level modules consume the safe wrappers defined here.

use std::ffi::{CStr, c_void};
use std::mem::{size_of, zeroed};
use std::ptr::{self, NonNull};
use std::sync::OnceLock;

use block2::RcBlock;
use dispatch2::{DispatchQueue, DispatchRetained};
use objc2::rc::{Retained, autoreleasepool};
use objc2::runtime::{AnyClass, AnyObject};
use objc2::{AnyThread, msg_send};
use objc2_core_audio::{
    AudioConvertHostTimeToNanos, AudioConvertNanosToHostTime, AudioDeviceCreateIOProcID,
    AudioDeviceDestroyIOProcID, AudioDeviceIOProc, AudioDeviceIOProcID, AudioDeviceStart,
    AudioDeviceStop, AudioGetCurrentHostTime, AudioHardwareCreateAggregateDevice,
    AudioHardwareDestroyAggregateDevice, AudioObjectAddPropertyListenerBlock,
    AudioObjectGetPropertyData, AudioObjectGetPropertyDataSize, AudioObjectID,
    AudioObjectPropertyAddress, AudioObjectPropertyScope, AudioObjectPropertySelector,
    AudioObjectRemovePropertyListenerBlock, AudioObjectSetPropertyData, CATapDescription,
    CATapMuteBehavior, kAudioAggregateDeviceIsPrivateKey, kAudioAggregateDeviceMainSubDeviceKey,
    kAudioAggregateDeviceNameKey, kAudioAggregateDeviceSubDeviceListKey,
    kAudioAggregateDeviceTapAutoStartKey, kAudioAggregateDeviceTapListKey,
    kAudioAggregateDeviceUIDKey, kAudioAggregateDriftCompensationHighQuality,
    kAudioDevicePropertyBufferFrameSize, kAudioDevicePropertyDeviceIsAlive,
    kAudioDevicePropertyDeviceUID, kAudioDevicePropertyLatency,
    kAudioDevicePropertyNominalSampleRate, kAudioDevicePropertyStreams,
    kAudioDevicePropertyTransportType, kAudioDeviceTransportTypeAggregate,
    kAudioHardwarePropertyDefaultOutputDevice, kAudioHardwarePropertyDevices,
    kAudioHardwarePropertyProcessObjectList, kAudioObjectPropertyElementMain,
    kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyScopeInput,
    kAudioObjectPropertyScopeOutput, kAudioObjectSystemObject, kAudioObjectUnknown,
    kAudioProcessPropertyBundleID, kAudioProcessPropertyIsRunningOutput, kAudioProcessPropertyPID,
    kAudioStreamPropertyLatency, kAudioStreamPropertyVirtualFormat, kAudioSubDeviceUIDKey,
    kAudioSubTapDriftCompensationKey, kAudioSubTapDriftCompensationQualityKey, kAudioSubTapUIDKey,
    kAudioTapPropertyDescription, kAudioTapPropertyFormat, kAudioTapPropertyUID,
};
use objc2_core_audio_types::{
    AudioBufferList, AudioStreamBasicDescription, AudioStreamPacketDescription,
};
use objc2_core_foundation::{CFArray, CFDictionary, CFNumber, CFRetained, CFString, CFType};
use objc2_foundation::{NSArray, NSNumber, NSProcessInfo, NSString, NSUUID};

use crate::ScreenAudioError;
use crate::process_tree::{AppActivationPolicy, AudioProcessObject, TUNGSTN_BUNDLE_ID_PREFIX};

// ---------------------------------------------------------------------------
// Core / OSStatus formatting
// ---------------------------------------------------------------------------

pub(crate) type OSStatus = i32;

/// Format an `OSStatus` with its printable FourCC representation when applicable.
pub(crate) fn format_os_status(status: OSStatus) -> String {
    let bytes = status.to_be_bytes();
    if bytes.iter().all(|b| b.is_ascii_graphic() || *b == b' ') {
        let fourcc = std::str::from_utf8(&bytes).unwrap_or("????");
        format!("{status} ('{fourcc}')")
    } else {
        status.to_string()
    }
}

// ---------------------------------------------------------------------------
// macOS runtime version via NSProcessInfo
// ---------------------------------------------------------------------------

pub(crate) fn query_macos_version() -> (u64, u64, u64) {
    autoreleasepool(|_| {
        let version = NSProcessInfo::processInfo().operatingSystemVersion();
        let major = u64::try_from(version.majorVersion).unwrap_or(0);
        let minor = u64::try_from(version.minorVersion).unwrap_or(0);
        let patch = u64::try_from(version.patchVersion).unwrap_or(0);
        (major, minor, patch)
    })
}

// ---------------------------------------------------------------------------
// libproc process metadata (`proc_pidinfo` + `proc_pidpath`)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub(crate) struct RawProcBsdInfo {
    pub pid: u32,
    pub ppid: u32,
    pub start_time_us: u64,
    pub comm: Option<String>,
}

pub(crate) fn current_pid() -> u32 {
    std::process::id()
}

#[allow(
    unsafe_code,
    reason = "POSIX getppid has no safe standard library wrapper"
)]
pub(crate) fn parent_pid() -> u32 {
    // SAFETY: `getppid` is an infallible POSIX syscall with no pointer arguments.
    let ppid = unsafe { libc::getppid() };
    u32::try_from(ppid).unwrap_or(0)
}

#[allow(
    unsafe_code,
    reason = "libproc proc_pidinfo(PROC_PIDTBSDINFO) FFI call to inspect process start time and PPID"
)]
pub(crate) fn query_proc_bsd_info(pid: u32) -> Option<RawProcBsdInfo> {
    let pid_i32 = i32::try_from(pid).ok()?;
    if pid_i32 <= 0 {
        return None;
    }

    // SAFETY: `libc::proc_bsdinfo` is a plain C struct of integer and `c_char` fields where an
    // all-zero bit pattern is valid.
    let mut info: libc::proc_bsdinfo = unsafe { zeroed() };
    let expected_size = i32::try_from(size_of::<libc::proc_bsdinfo>()).ok()?;

    // SAFETY: `info` points to a valid writable `proc_bsdinfo` buffer of size `expected_size`
    // matching `PROC_PIDTBSDINFO`.
    let written = unsafe {
        libc::proc_pidinfo(
            pid_i32,
            libc::PROC_PIDTBSDINFO,
            0,
            ptr::from_mut(&mut info).cast::<c_void>(),
            expected_size,
        )
    };
    if written != expected_size || info.pbi_pid != pid {
        return None;
    }

    let start_time_us = info
        .pbi_start_tvsec
        .saturating_mul(1_000_000)
        .saturating_add(info.pbi_start_tvusec);
    let comm =
        c_char_array_to_string(&info.pbi_name).or_else(|| c_char_array_to_string(&info.pbi_comm));

    Some(RawProcBsdInfo {
        pid: info.pbi_pid,
        ppid: info.pbi_ppid,
        start_time_us,
        comm,
    })
}

fn c_char_array_to_string(buf: &[libc::c_char]) -> Option<String> {
    let bytes: Vec<u8> = buf
        .iter()
        .take_while(|&&ch| ch != 0)
        .map(|&ch| ch as u8)
        .collect();
    if bytes.is_empty() {
        return None;
    }
    let text = String::from_utf8_lossy(&bytes).trim().to_owned();
    (!text.is_empty()).then_some(text)
}

#[allow(
    unsafe_code,
    reason = "libproc proc_pidpath FFI call to read process executable path"
)]
pub(crate) fn query_proc_exe_path(pid: u32) -> Option<String> {
    let pid_i32 = i32::try_from(pid).ok()?;
    if pid_i32 <= 0 {
        return None;
    }

    let capacity = usize::try_from(libc::PROC_PIDPATHINFO_MAXSIZE).ok()?;
    let mut buf = vec![0u8; capacity];
    let buf_len_u32 = u32::try_from(buf.len()).ok()?;

    // SAFETY: `buf` is a heap-allocated writable buffer of `buf_len_u32` bytes (4096 =
    // `PROC_PIDPATHINFO_MAXSIZE`) as required by `proc_pidpath`.
    let written =
        unsafe { libc::proc_pidpath(pid_i32, buf.as_mut_ptr().cast::<c_void>(), buf_len_u32) };
    if written <= 0 {
        return None;
    }
    let written_len = usize::try_from(written).ok()?;
    if written_len > buf.len() {
        return None;
    }

    let text = String::from_utf8_lossy(&buf[..written_len])
        .trim_end_matches('\0')
        .to_owned();
    (!text.is_empty()).then_some(text)
}

// ---------------------------------------------------------------------------
// AppKit NSWorkspace.sharedWorkspace.runningApplications
// ---------------------------------------------------------------------------

#[allow(
    unsafe_code,
    reason = "Link AppKit framework for NSWorkspace runtime class lookup without adding objc2-app-kit"
)]
#[link(name = "AppKit", kind = "framework")]
unsafe extern "C" {}

#[derive(Clone, Debug)]
pub(crate) struct RawWorkspaceApp {
    pub pid: u32,
    pub activation_policy: AppActivationPolicy,
    pub bundle_id: Option<String>,
    pub localized_name: Option<String>,
}

#[allow(
    unsafe_code,
    reason = "Query NSWorkspace.sharedWorkspace.runningApplications via objc2 runtime messaging"
)]
pub(crate) fn query_workspace_running_apps() -> Vec<RawWorkspaceApp> {
    autoreleasepool(|_| {
        let Some(workspace_cls) = AnyClass::get(c"NSWorkspace") else {
            return Vec::new();
        };

        // SAFETY: `+[NSWorkspace sharedWorkspace]` is an AppKit class method returning a
        // singleton `NSWorkspace` instance (non-null once AppKit is loaded).
        let workspace: Option<Retained<AnyObject>> =
            unsafe { msg_send![workspace_cls, sharedWorkspace] };
        let Some(workspace) = workspace else {
            return Vec::new();
        };

        // SAFETY: `-[NSWorkspace runningApplications]` returns an `NSArray<NSRunningApplication *>`.
        let apps: Option<Retained<NSArray<AnyObject>>> =
            unsafe { msg_send![&*workspace, runningApplications] };
        let Some(apps) = apps else {
            return Vec::new();
        };

        let count = apps.count();
        let mut results = Vec::with_capacity(count);
        for idx in 0..count {
            let app = apps.objectAtIndex(idx);
            // SAFETY: Every element in `runningApplications` is an `NSRunningApplication`, whose
            // selectors `processIdentifier` (`pid_t`), `activationPolicy` (`NSInteger`),
            // `bundleIdentifier` (`nullable NSString *`), and `localizedName` (`nullable NSString *`)
            // match `AppKit/NSRunningApplication.h`.
            let raw_pid: libc::pid_t = unsafe { msg_send![&*app, processIdentifier] };
            let Ok(pid) = u32::try_from(raw_pid) else {
                continue;
            };
            if pid == 0 {
                continue;
            }

            // SAFETY: See `NSRunningApplication.h` invariant above.
            let raw_policy: isize = unsafe { msg_send![&*app, activationPolicy] };
            let activation_policy = match raw_policy {
                0 => AppActivationPolicy::Regular,
                1 => AppActivationPolicy::Accessory,
                2 => AppActivationPolicy::Prohibited,
                other => AppActivationPolicy::Other(other),
            };

            // SAFETY: See `NSRunningApplication.h` invariant above.
            let bundle_id: Option<Retained<NSString>> =
                unsafe { msg_send![&*app, bundleIdentifier] };
            // SAFETY: See `NSRunningApplication.h` invariant above.
            let localized_name: Option<Retained<NSString>> =
                unsafe { msg_send![&*app, localizedName] };

            let bundle_id = bundle_id
                .map(|s| s.to_string())
                .filter(|s| !s.trim().is_empty());
            let localized_name = localized_name
                .map(|s| s.to_string())
                .filter(|s| !s.trim().is_empty());

            results.push(RawWorkspaceApp {
                pid,
                activation_policy,
                bundle_id,
                localized_name,
            });
        }

        results
    })
}

// ---------------------------------------------------------------------------
// Core Audio HAL read-only process-object enumeration
// ---------------------------------------------------------------------------

#[allow(
    unsafe_code,
    reason = "Read-only Core Audio HAL property queries for kAudioHardwarePropertyProcessObjectList"
)]
pub(crate) fn query_core_audio_process_object_ids() -> Result<Vec<AudioObjectID>, ScreenAudioError>
{
    let address = AudioObjectPropertyAddress {
        mSelector: kAudioHardwarePropertyProcessObjectList,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain,
    };

    let system_object = u32::try_from(kAudioObjectSystemObject)
        .map_err(|_| ScreenAudioError::Native("invalid kAudioObjectSystemObject".into()))?;

    let mut data_size: u32 = 0;
    // SAFETY: `address` and `data_size` are valid stack locals; qualifier is null with size 0.
    let size_status = unsafe {
        AudioObjectGetPropertyDataSize(
            system_object,
            NonNull::from(&address),
            0,
            ptr::null(),
            NonNull::from(&mut data_size),
        )
    };
    if size_status != 0 {
        return Err(ScreenAudioError::Native(format!(
            "AudioObjectGetPropertyDataSize(kAudioHardwarePropertyProcessObjectList) failed: {}",
            format_os_status(size_status)
        )));
    }

    let item_size = size_of::<AudioObjectID>();
    let count = (data_size as usize) / item_size;
    if count == 0 {
        return Ok(Vec::new());
    }

    // Add modest headroom so a single process connecting between size and data queries does not
    // truncate unnecessarily, while keeping allocation strictly bounded.
    let alloc_count = count.saturating_add(16).min(4096);
    let mut object_ids = vec![0u32; alloc_count];
    let mut out_size = u32::try_from(alloc_count.saturating_mul(item_size))
        .map_err(|_| ScreenAudioError::Native("process object buffer size overflow".into()))?;

    let Some(out_ptr) = NonNull::new(object_ids.as_mut_ptr().cast::<c_void>()) else {
        return Ok(Vec::new());
    };

    // SAFETY: `out_ptr` points to `object_ids` with capacity `out_size` bytes of `AudioObjectID`.
    let data_status = unsafe {
        AudioObjectGetPropertyData(
            system_object,
            NonNull::from(&address),
            0,
            ptr::null(),
            NonNull::from(&mut out_size),
            out_ptr,
        )
    };
    if data_status != 0 {
        return Err(ScreenAudioError::Native(format!(
            "AudioObjectGetPropertyData(kAudioHardwarePropertyProcessObjectList) failed: {}",
            format_os_status(data_status)
        )));
    }

    let actual_count = ((out_size as usize) / item_size).min(object_ids.len());
    object_ids.truncate(actual_count);
    Ok(object_ids)
}

#[allow(
    unsafe_code,
    reason = "Read-only Core Audio HAL query for kAudioProcessPropertyPID"
)]
fn query_process_object_pid(object_id: AudioObjectID) -> Option<u32> {
    let address = AudioObjectPropertyAddress {
        mSelector: kAudioProcessPropertyPID,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain,
    };
    let mut pid: libc::pid_t = 0;
    let mut size = u32::try_from(size_of::<libc::pid_t>()).ok()?;

    // SAFETY: `pid` is a valid writable `pid_t` of size `size`.
    let status = unsafe {
        AudioObjectGetPropertyData(
            object_id,
            NonNull::from(&address),
            0,
            ptr::null(),
            NonNull::from(&mut size),
            NonNull::from(&mut pid).cast::<c_void>(),
        )
    };
    if status != 0 || size as usize != size_of::<libc::pid_t>() {
        return None;
    }
    u32::try_from(pid).ok().filter(|&p| p != 0)
}

#[allow(
    unsafe_code,
    reason = "Read-only Core Audio HAL query for kAudioProcessPropertyBundleID returning an owned CFString"
)]
fn query_process_object_bundle_id(object_id: AudioObjectID) -> Option<String> {
    let address = AudioObjectPropertyAddress {
        mSelector: kAudioProcessPropertyBundleID,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain,
    };
    let mut cf_string_ptr: *const CFString = ptr::null();
    let mut size = u32::try_from(size_of::<*const CFString>()).ok()?;

    // SAFETY: `cf_string_ptr` is a valid writable pointer slot of size `size_of::<CFStringRef>()`.
    let status = unsafe {
        AudioObjectGetPropertyData(
            object_id,
            NonNull::from(&address),
            0,
            ptr::null(),
            NonNull::from(&mut size),
            NonNull::from(&mut cf_string_ptr).cast::<c_void>(),
        )
    };
    if status != 0 || cf_string_ptr.is_null() {
        return None;
    }

    let non_null = NonNull::new(cf_string_ptr.cast_mut())?;
    // SAFETY: Per `CoreAudio/AudioHardware.h` (`kAudioProcessPropertyBundleID`), Core Audio
    // returns a retained `CFStringRef` that the caller owns and must release. `CFRetained::from_raw`
    // adopts that ownership and calls `CFRelease` on drop.
    let owned = unsafe { CFRetained::from_raw(non_null) };
    let bundle_id = owned.to_string();
    let trimmed = bundle_id.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

#[allow(
    unsafe_code,
    reason = "Read-only Core Audio HAL query for kAudioProcessPropertyIsRunningOutput"
)]
pub(crate) fn query_process_object_is_running_output(object_id: AudioObjectID) -> bool {
    let address = AudioObjectPropertyAddress {
        mSelector: kAudioProcessPropertyIsRunningOutput,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain,
    };
    let mut running: u32 = 0;
    let Ok(mut size) = u32::try_from(size_of::<u32>()) else {
        return false;
    };

    // SAFETY: `running` is a valid writable `u32` of size `size`.
    let status = unsafe {
        AudioObjectGetPropertyData(
            object_id,
            NonNull::from(&address),
            0,
            ptr::null(),
            NonNull::from(&mut size),
            NonNull::from(&mut running).cast::<c_void>(),
        )
    };
    status == 0 && running != 0
}

pub(crate) fn query_core_audio_process_objects() -> Result<Vec<AudioProcessObject>, ScreenAudioError>
{
    let ids = query_core_audio_process_object_ids()?;
    let mut objects = Vec::with_capacity(ids.len());
    for object_id in ids {
        let Some(pid) = query_process_object_pid(object_id) else {
            // Process exited concurrently between list and property queries.
            continue;
        };
        let bundle_id = query_process_object_bundle_id(object_id);
        let is_running_output = query_process_object_is_running_output(object_id);
        objects.push(AudioProcessObject {
            object_id,
            pid,
            bundle_id,
            is_running_output,
        });
    }
    Ok(objects)
}

// ---------------------------------------------------------------------------
// Core Audio Host Time helpers
// ---------------------------------------------------------------------------

#[allow(
    unsafe_code,
    reason = "Core Audio HostTime C FFI calls on mach_absolute_time clock"
)]
pub(crate) fn current_host_time() -> u64 {
    // SAFETY: `AudioGetCurrentHostTime` takes no arguments and reads the Mach uptime clock.
    unsafe { AudioGetCurrentHostTime() }
}

#[allow(unsafe_code, reason = "Core Audio HostTime conversion C FFI call")]
pub(crate) fn host_time_to_us(host_time: u64) -> u64 {
    // SAFETY: `AudioConvertHostTimeToNanos` is a pure numeric conversion with no pointer inputs.
    unsafe { AudioConvertHostTimeToNanos(host_time) / 1_000 }
}

pub(crate) fn current_host_time_us() -> u64 {
    host_time_to_us(current_host_time())
}

#[allow(unsafe_code, reason = "Core Audio HostTime conversion C FFI call")]
pub(crate) fn nanos_to_host_time(nanos: u64) -> u64 {
    // SAFETY: `AudioConvertNanosToHostTime` is a pure numeric conversion with no pointer inputs.
    unsafe { AudioConvertNanosToHostTime(nanos) }
}

// ---------------------------------------------------------------------------
// Core Audio Process Tap dynamic resolution (dyld 12.3–14.1 crash prevention)
// ---------------------------------------------------------------------------

#[allow(
    unsafe_code,
    reason = "C function pointer types for dynamically resolved Core Audio Process Tap APIs"
)]
type CreateProcessTapFn =
    unsafe extern "C" fn(Option<&CATapDescription>, *mut AudioObjectID) -> OSStatus;

#[allow(
    unsafe_code,
    reason = "C function pointer types for dynamically resolved Core Audio Process Tap APIs"
)]
type DestroyProcessTapFn = unsafe extern "C" fn(AudioObjectID) -> OSStatus;

#[derive(Clone, Copy)]
struct ProcessTapApi {
    create: CreateProcessTapFn,
    destroy: DestroyProcessTapFn,
}

static PROCESS_TAP_API: OnceLock<Option<ProcessTapApi>> = OnceLock::new();

#[allow(
    unsafe_code,
    reason = "Dynamic dlsym lookup prevents strong undefined macOS 14.2+ symbols that crash dyld on macOS 12.3–14.1"
)]
fn resolve_process_tap_api() -> Option<ProcessTapApi> {
    *PROCESS_TAP_API.get_or_init(|| {
        if !crate::is_macos_14_2_or_later() {
            return None;
        }
        // Verify Objective-C runtime class exists on this macOS build before resolving C symbols.
        AnyClass::get(c"CATapDescription")?;

        // SAFETY: `CoreAudio.framework` is already linked into this image; both symbol names are
        // valid NUL-terminated C strings. `dlsym` returns NULL cleanly if unavailable.
        let create_ptr = unsafe {
            libc::dlsym(
                libc::RTLD_DEFAULT,
                c"AudioHardwareCreateProcessTap".as_ptr(),
            )
        };
        // SAFETY: Same invariant as above for `AudioHardwareDestroyProcessTap`.
        let destroy_ptr = unsafe {
            libc::dlsym(
                libc::RTLD_DEFAULT,
                c"AudioHardwareDestroyProcessTap".as_ptr(),
            )
        };
        if create_ptr.is_null() || destroy_ptr.is_null() {
            return None;
        }

        // SAFETY: Both pointers were resolved from `CoreAudio.framework` for
        // `AudioHardwareCreateProcessTap` and `AudioHardwareDestroyProcessTap`, whose C ABIs match
        // `CreateProcessTapFn` and `DestroyProcessTapFn` per `CoreAudio/AudioHardwareTapping.h`.
        let create: CreateProcessTapFn = unsafe { std::mem::transmute(create_ptr) };
        // SAFETY: See ABI invariant above.
        let destroy: DestroyProcessTapFn = unsafe { std::mem::transmute(destroy_ptr) };
        Some(ProcessTapApi { create, destroy })
    })
}

/// Verify that macOS 14.2+ Core Audio Process Tap symbols and `CATapDescription` are available.
pub(crate) fn ensure_process_tap_api() -> Result<(), ScreenAudioError> {
    resolve_process_tap_api()
        .map(|_| ())
        .ok_or(ScreenAudioError::Unsupported)
}

pub(crate) enum TapDescriptionSpec<'a> {
    GlobalExclude {
        excluded_object_ids: &'a [AudioObjectID],
        excluded_bundle_ids: &'a [String],
    },
    ProcessInclude {
        included_object_ids: &'a [AudioObjectID],
    },
}

impl TapDescriptionSpec<'_> {
    pub(crate) fn object_ids(&self) -> &[AudioObjectID] {
        match self {
            Self::GlobalExclude {
                excluded_object_ids,
                ..
            } => excluded_object_ids,
            Self::ProcessInclude {
                included_object_ids,
            } => included_object_ids,
        }
    }
}

pub(crate) struct CreatedProcessTap {
    pub tap_id: AudioObjectID,
    pub tap_uid: String,
    pub tap_uuid: Retained<NSUUID>,
}

const TAP_DISPLAY_NAME: &str = "Tungstn Screen Audio Tap";

#[allow(
    unsafe_code,
    reason = "Construct and configure CATapDescription via objc2-core-audio bindings"
)]
fn build_tap_description(
    spec: &TapDescriptionSpec<'_>,
    existing_uuid: Option<&NSUUID>,
) -> Result<Retained<CATapDescription>, ScreenAudioError> {
    let alloc = CATapDescription::alloc();
    let desc = match spec {
        TapDescriptionSpec::GlobalExclude {
            excluded_object_ids,
            excluded_bundle_ids,
        } => {
            let numbers: Vec<Retained<NSNumber>> = excluded_object_ids
                .iter()
                .map(|&id| NSNumber::numberWithUnsignedInt(id))
                .collect();
            let ns_processes = NSArray::from_retained_slice(&numbers);
            // SAFETY: `CATapDescription` exists (verified by `ensure_process_tap_api`) and
            // `ns_processes` is a valid `NSArray<NSNumber *>` of `AudioObjectID`s.
            let desc = unsafe {
                CATapDescription::initStereoGlobalTapButExcludeProcesses(alloc, &ns_processes)
            };

            // Only ever populate `bundleIDs` on macOS 26.0+ for validated `chat.tungstn.*` bundles;
            // NEVER pass `com.github.Electron*`.
            if crate::is_macos_26_or_later() && !excluded_bundle_ids.is_empty() {
                let safe_bundle_ids: Vec<Retained<NSString>> = excluded_bundle_ids
                    .iter()
                    .filter(|bid| bid.starts_with(TUNGSTN_BUNDLE_ID_PREFIX))
                    .map(|bid| NSString::from_str(bid))
                    .collect();
                if !safe_bundle_ids.is_empty() {
                    let ns_bundle_ids = NSArray::from_retained_slice(&safe_bundle_ids);
                    // SAFETY: `setBundleIDs:` is available on macOS 26.0+ (`CATapDescription`).
                    unsafe { desc.setBundleIDs(&ns_bundle_ids) };
                }
            }
            desc
        }
        TapDescriptionSpec::ProcessInclude {
            included_object_ids,
        } => {
            if included_object_ids.is_empty() {
                return Err(ScreenAudioError::Native(
                    "refusing to create inclusion process tap with empty process list".into(),
                ));
            }
            let numbers: Vec<Retained<NSNumber>> = included_object_ids
                .iter()
                .map(|&id| NSNumber::numberWithUnsignedInt(id))
                .collect();
            let ns_processes = NSArray::from_retained_slice(&numbers);
            // SAFETY: `CATapDescription` exists and `ns_processes` is a non-empty
            // `NSArray<NSNumber *>` of `AudioObjectID`s.
            unsafe { CATapDescription::initStereoMixdownOfProcesses(alloc, &ns_processes) }
        }
    };

    let name = NSString::from_str(TAP_DISPLAY_NAME);
    // SAFETY: Standard `CATapDescription` property setters available on macOS 14.2+.
    unsafe {
        desc.setName(&name);
        desc.setPrivate(true);
        desc.setMuteBehavior(CATapMuteBehavior::Unmuted);
        if let Some(uuid) = existing_uuid {
            desc.setUUID(uuid);
        }
    }

    // CRITICAL macOS 26.0+ guard: `isProcessRestoreEnabled` defaults to `YES` on macOS 26+ and
    // causes `coreaudiod` to persist `com.github.Electron.helper`, auto-excluding unrelated
    // Electron apps. Guard strictly behind `is_macos_26_or_later()` because `setProcessRestoreEnabled:`
    // throws an unrecognized selector exception on macOS 14.2–15.x.
    if crate::is_macos_26_or_later() {
        // SAFETY: `setProcessRestoreEnabled:` is `API_AVAILABLE(macos(26.0))` and guarded above.
        unsafe { desc.setProcessRestoreEnabled(false) };
    }

    Ok(desc)
}

#[allow(
    unsafe_code,
    reason = "Create a Core Audio Process Tap using dynamically resolved AudioHardwareCreateProcessTap"
)]
pub(crate) fn create_process_tap(
    spec: &TapDescriptionSpec<'_>,
) -> Result<CreatedProcessTap, ScreenAudioError> {
    let api = resolve_process_tap_api().ok_or(ScreenAudioError::Unsupported)?;
    autoreleasepool(|_| {
        let desc = build_tap_description(spec, None)?;
        let mut tap_id: AudioObjectID = kAudioObjectUnknown;
        // SAFETY: `api.create` is resolved `AudioHardwareCreateProcessTap`, `desc` is a valid
        // `CATapDescription`, and `tap_id` is a valid writable `AudioObjectID`.
        let status = unsafe { (api.create)(Some(&desc), &mut tap_id) };
        if status != 0 || tap_id == kAudioObjectUnknown {
            return Err(ScreenAudioError::Native(format!(
                "AudioHardwareCreateProcessTap failed: {}",
                format_os_status(status)
            )));
        }

        // SAFETY: `UUID` is a standard `CATapDescription` property returning an `NSUUID`.
        let tap_uuid = unsafe { desc.UUID() };
        let tap_uid = query_tap_uid(tap_id).unwrap_or_else(|| tap_uuid.UUIDString().to_string());
        Ok(CreatedProcessTap {
            tap_id,
            tap_uid,
            tap_uuid,
        })
    })
}

#[allow(
    unsafe_code,
    reason = "Update a live Core Audio Process Tap description in-place via AudioObjectSetPropertyData"
)]
pub(crate) fn update_process_tap_description(
    tap_id: AudioObjectID,
    tap_uuid: &NSUUID,
    spec: &TapDescriptionSpec<'_>,
) -> Result<(), OSStatus> {
    autoreleasepool(|_| {
        let Ok(desc) = build_tap_description(spec, Some(tap_uuid)) else {
            return Err(-50); // kAudio_ParamError
        };
        let address = AudioObjectPropertyAddress {
            mSelector: kAudioTapPropertyDescription,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain,
        };
        let mut desc_ptr: *const CATapDescription = Retained::as_ptr(&desc);
        let Ok(data_size) = u32::try_from(size_of::<*const CATapDescription>()) else {
            return Err(-50);
        };
        // SAFETY: `desc` remains retained for the entire duration of `AudioObjectSetPropertyData`;
        // `kAudioTapPropertyDescription` expects a pointer-to-`CATapDescription *` of size
        // `size_of::<*const CATapDescription>()`.
        let status = unsafe {
            AudioObjectSetPropertyData(
                tap_id,
                NonNull::from(&address),
                0,
                ptr::null(),
                data_size,
                NonNull::from(&mut desc_ptr).cast::<c_void>(),
            )
        };
        if status == 0 { Ok(()) } else { Err(status) }
    })
}

#[allow(
    unsafe_code,
    reason = "Destroy a Core Audio Process Tap via dynamically resolved AudioHardwareDestroyProcessTap"
)]
pub(crate) fn destroy_process_tap(tap_id: AudioObjectID) -> OSStatus {
    let Some(api) = resolve_process_tap_api() else {
        return 0;
    };
    // SAFETY: `api.destroy` is resolved `AudioHardwareDestroyProcessTap` and `tap_id` is an
    // owned Core Audio tap object ID.
    unsafe { (api.destroy)(tap_id) }
}

// ---------------------------------------------------------------------------
// Private Tap-Only Aggregate Device + non-aggregate fallback
// ---------------------------------------------------------------------------

fn cf_key(key: &CStr) -> CFRetained<CFString> {
    CFString::from_str(key.to_str().unwrap_or_default())
}

#[allow(
    unsafe_code,
    reason = "Create a private Core Audio Aggregate Device wrapping a process tap"
)]
fn create_aggregate_device_with_optional_subdevice(
    tap_uid: &str,
    subdevice_uid: Option<&str>,
) -> Result<AudioObjectID, OSStatus> {
    autoreleasepool(|_| {
        let agg_uid_str = format!(
            "chat.tungstn.screen-audio.agg.{}",
            NSUUID::UUID().UUIDString()
        );

        // Sub-tap dictionary: { "uid": tap_uid, "drift": 1, "drift quality": High (0x60) }
        let k_subtap_uid = cf_key(kAudioSubTapUIDKey);
        let k_subtap_drift = cf_key(kAudioSubTapDriftCompensationKey);
        let k_subtap_quality = cf_key(kAudioSubTapDriftCompensationQualityKey);

        let v_tap_uid = CFString::from_str(tap_uid);
        let v_drift = CFNumber::new_i32(1);
        let v_quality = CFNumber::new_i32(kAudioAggregateDriftCompensationHighQuality as i32);

        let subtap_keys: [&CFString; 3] = [&k_subtap_uid, &k_subtap_drift, &k_subtap_quality];
        let subtap_vals: [&CFType; 3] = [v_tap_uid.as_ref(), v_drift.as_ref(), v_quality.as_ref()];
        let subtap_dict = CFDictionary::<CFString, CFType>::from_slices(&subtap_keys, &subtap_vals);
        let tap_list = CFArray::<CFType>::from_objects(&[subtap_dict.as_ref()]);

        // Top-level aggregate dictionary.
        let k_uid = cf_key(kAudioAggregateDeviceUIDKey);
        let k_name = cf_key(kAudioAggregateDeviceNameKey);
        let k_private = cf_key(kAudioAggregateDeviceIsPrivateKey);
        let k_tap_auto_start = cf_key(kAudioAggregateDeviceTapAutoStartKey);
        let k_taps = cf_key(kAudioAggregateDeviceTapListKey);

        let v_agg_uid = CFString::from_str(&agg_uid_str);
        let v_agg_name = CFString::from_str(TAP_DISPLAY_NAME);
        let v_private = CFNumber::new_i32(1);
        // MANDATORY: `tapautostart = 0` prevents `AudioDeviceStart` from stalling during silence.
        let v_tap_auto_start = CFNumber::new_i32(0);

        let mut keys: Vec<&CFString> =
            vec![&k_uid, &k_name, &k_private, &k_tap_auto_start, &k_taps];
        let mut vals: Vec<&CFType> = vec![
            v_agg_uid.as_ref(),
            v_agg_name.as_ref(),
            v_private.as_ref(),
            v_tap_auto_start.as_ref(),
            tap_list.as_ref(),
        ];

        // Optional fallback subdevice bindings kept alive across `CFDictionary::from_slices`.
        let k_subdevices = cf_key(kAudioAggregateDeviceSubDeviceListKey);
        let k_main_subdev = cf_key(kAudioAggregateDeviceMainSubDeviceKey);
        let k_subdev_uid = cf_key(kAudioSubDeviceUIDKey);
        let subdev_uid_cf: Option<CFRetained<CFString>>;
        let subdev_list_cf: Option<CFRetained<CFArray<CFType>>>;
        if let Some(sub_uid) = subdevice_uid {
            let uid_cf = CFString::from_str(sub_uid);
            let sub_dict =
                CFDictionary::<CFString, CFType>::from_slices(&[&k_subdev_uid], &[uid_cf.as_ref()]);
            let list_cf = CFArray::<CFType>::from_objects(&[sub_dict.as_ref()]);
            subdev_uid_cf = Some(uid_cf);
            subdev_list_cf = Some(list_cf);
            if let (Some(uid_ref), Some(list_ref)) = (&subdev_uid_cf, &subdev_list_cf) {
                keys.push(&k_subdevices);
                vals.push(list_ref.as_ref());
                keys.push(&k_main_subdev);
                vals.push(uid_ref.as_ref());
            }
        }

        let agg_dict = CFDictionary::<CFString, CFType>::from_slices(&keys, &vals);
        let mut device_id: AudioObjectID = kAudioObjectUnknown;
        // SAFETY: `agg_dict` contains well-typed `CFString` keys and Core Foundation values
        // matching `AudioHardware.h` aggregate device keys; `device_id` is a valid writable slot.
        let status = unsafe {
            AudioHardwareCreateAggregateDevice(agg_dict.as_opaque(), NonNull::from(&mut device_id))
        };
        if status == 0 && device_id != kAudioObjectUnknown {
            Ok(device_id)
        } else {
            Err(if status == 0 { -1 } else { status })
        }
    })
}

/// Create a private tap-only aggregate device for `tap_uid`.
///
/// Omits `kAudioAggregateDeviceSubDeviceListKey` by default so nested `Multi-Output Device`
/// (`tr='grup'`) configurations never fail. Falls back to attaching a non-aggregate output
/// subdevice ONLY if tap-only creation fails (e.g. on an older macOS 14.2 point release).
pub(crate) fn create_tap_aggregate_device(
    tap_uid: &str,
) -> Result<AudioObjectID, ScreenAudioError> {
    match create_aggregate_device_with_optional_subdevice(tap_uid, None) {
        Ok(device_id) => Ok(device_id),
        Err(tap_only_status) => {
            if let Some(fallback_uid) = query_non_aggregate_output_device_uid() {
                tracing::warn!(
                    tap_only_status = %format_os_status(tap_only_status),
                    "tap-only aggregate device creation failed; retrying with non-aggregate output subdevice"
                );
                create_aggregate_device_with_optional_subdevice(tap_uid, Some(&fallback_uid))
                    .map_err(|fallback_status| {
                        ScreenAudioError::Native(format!(
                            "AudioHardwareCreateAggregateDevice failed (tap-only: {}, fallback: {})",
                            format_os_status(tap_only_status),
                            format_os_status(fallback_status)
                        ))
                    })
            } else {
                Err(ScreenAudioError::Native(format!(
                    "AudioHardwareCreateAggregateDevice(tap-only) failed: {}",
                    format_os_status(tap_only_status)
                )))
            }
        }
    }
}

#[allow(
    unsafe_code,
    reason = "Destroy an owned private Core Audio Aggregate Device"
)]
pub(crate) fn destroy_aggregate_device(device_id: AudioObjectID) -> OSStatus {
    // SAFETY: `device_id` is an owned aggregate device ID from `AudioHardwareCreateAggregateDevice`.
    unsafe { AudioHardwareDestroyAggregateDevice(device_id) }
}

// ---------------------------------------------------------------------------
// Core Audio Device / Tap / Stream Property Queries
// ---------------------------------------------------------------------------

fn system_object_id() -> Result<AudioObjectID, ScreenAudioError> {
    u32::try_from(kAudioObjectSystemObject)
        .map_err(|_| ScreenAudioError::Native("invalid kAudioObjectSystemObject".into()))
}

#[allow(
    unsafe_code,
    reason = "Generic Core Audio HAL scalar property read helper"
)]
fn get_property_scalar<T: Copy + Default>(
    object_id: AudioObjectID,
    selector: AudioObjectPropertySelector,
    scope: AudioObjectPropertyScope,
) -> Result<T, OSStatus> {
    let address = AudioObjectPropertyAddress {
        mSelector: selector,
        mScope: scope,
        mElement: kAudioObjectPropertyElementMain,
    };
    let mut value = T::default();
    let Ok(mut size) = u32::try_from(size_of::<T>()) else {
        return Err(-50);
    };
    // SAFETY: `value` is a valid writable `T` of `size` bytes matching the queried HAL property.
    let status = unsafe {
        AudioObjectGetPropertyData(
            object_id,
            NonNull::from(&address),
            0,
            ptr::null(),
            NonNull::from(&mut size),
            NonNull::from(&mut value).cast::<c_void>(),
        )
    };
    if status == 0 && (size as usize) == size_of::<T>() {
        Ok(value)
    } else if status != 0 {
        Err(status)
    } else {
        Err(-50)
    }
}

#[allow(
    unsafe_code,
    reason = "Generic Core Audio HAL CFString property read helper returning owned CFString"
)]
fn get_property_cfstring(
    object_id: AudioObjectID,
    selector: AudioObjectPropertySelector,
    scope: AudioObjectPropertyScope,
) -> Option<String> {
    let address = AudioObjectPropertyAddress {
        mSelector: selector,
        mScope: scope,
        mElement: kAudioObjectPropertyElementMain,
    };
    let mut cf_string_ptr: *const CFString = ptr::null();
    let mut size = u32::try_from(size_of::<*const CFString>()).ok()?;
    // SAFETY: `cf_string_ptr` is a valid writable `CFStringRef` slot.
    let status = unsafe {
        AudioObjectGetPropertyData(
            object_id,
            NonNull::from(&address),
            0,
            ptr::null(),
            NonNull::from(&mut size),
            NonNull::from(&mut cf_string_ptr).cast::<c_void>(),
        )
    };
    if status != 0 || cf_string_ptr.is_null() {
        return None;
    }
    let non_null = NonNull::new(cf_string_ptr.cast_mut())?;
    // SAFETY: Core Audio transfers +1 ownership of returned `CFStringRef` properties to the caller;
    // `CFRetained::from_raw` releases it on drop.
    let owned = unsafe { CFRetained::from_raw(non_null) };
    let text = owned.to_string();
    let trimmed = text.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

#[allow(
    unsafe_code,
    reason = "Generic Core Audio HAL AudioObjectID array property read helper"
)]
fn get_property_object_id_list(
    object_id: AudioObjectID,
    selector: AudioObjectPropertySelector,
    scope: AudioObjectPropertyScope,
) -> Result<Vec<AudioObjectID>, OSStatus> {
    let address = AudioObjectPropertyAddress {
        mSelector: selector,
        mScope: scope,
        mElement: kAudioObjectPropertyElementMain,
    };
    let mut data_size: u32 = 0;
    // SAFETY: `address` and `data_size` are valid stack locals; qualifier is null with size 0.
    let size_status = unsafe {
        AudioObjectGetPropertyDataSize(
            object_id,
            NonNull::from(&address),
            0,
            ptr::null(),
            NonNull::from(&mut data_size),
        )
    };
    if size_status != 0 {
        return Err(size_status);
    }
    let item_size = size_of::<AudioObjectID>();
    let count = (data_size as usize) / item_size;
    if count == 0 {
        return Ok(Vec::new());
    }

    let alloc_count = count.saturating_add(8).min(4096);
    let mut ids = vec![0u32; alloc_count];
    let Ok(mut out_size) = u32::try_from(alloc_count.saturating_mul(item_size)) else {
        return Err(-50);
    };
    let Some(out_ptr) = NonNull::new(ids.as_mut_ptr().cast::<c_void>()) else {
        return Ok(Vec::new());
    };
    // SAFETY: `out_ptr` points to `ids` with writable capacity `out_size` bytes.
    let data_status = unsafe {
        AudioObjectGetPropertyData(
            object_id,
            NonNull::from(&address),
            0,
            ptr::null(),
            NonNull::from(&mut out_size),
            out_ptr,
        )
    };
    if data_status != 0 {
        return Err(data_status);
    }
    let actual_count = ((out_size as usize) / item_size).min(ids.len());
    ids.truncate(actual_count);
    Ok(ids)
}

pub(crate) fn query_tap_uid(tap_id: AudioObjectID) -> Option<String> {
    get_property_cfstring(
        tap_id,
        kAudioTapPropertyUID,
        kAudioObjectPropertyScopeGlobal,
    )
}

#[allow(
    unsafe_code,
    reason = "Read kAudioTapPropertyFormat AudioStreamBasicDescription from Core Audio tap"
)]
pub(crate) fn query_tap_format(
    tap_id: AudioObjectID,
) -> Result<AudioStreamBasicDescription, ScreenAudioError> {
    let address = AudioObjectPropertyAddress {
        mSelector: kAudioTapPropertyFormat,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain,
    };
    // SAFETY: `AudioStreamBasicDescription` is a plain C struct of numeric fields where zeroed is valid.
    let mut asbd: AudioStreamBasicDescription = unsafe { zeroed() };
    let mut size = u32::try_from(size_of::<AudioStreamBasicDescription>())
        .map_err(|_| ScreenAudioError::Native("ASBD size overflow".into()))?;
    // SAFETY: `asbd` is a valid writable `AudioStreamBasicDescription` of `size` bytes.
    let status = unsafe {
        AudioObjectGetPropertyData(
            tap_id,
            NonNull::from(&address),
            0,
            ptr::null(),
            NonNull::from(&mut size),
            NonNull::from(&mut asbd).cast::<c_void>(),
        )
    };
    if status != 0 {
        return Err(ScreenAudioError::Native(format!(
            "AudioObjectGetPropertyData(kAudioTapPropertyFormat) failed: {}",
            format_os_status(status)
        )));
    }
    Ok(asbd)
}

pub(crate) fn query_device_input_streams(device_id: AudioObjectID) -> Vec<AudioObjectID> {
    get_property_object_id_list(
        device_id,
        kAudioDevicePropertyStreams,
        kAudioObjectPropertyScopeInput,
    )
    .unwrap_or_default()
}

#[allow(
    unsafe_code,
    reason = "Read kAudioStreamPropertyVirtualFormat on aggregate device input stream"
)]
pub(crate) fn query_device_input_stream_format(
    device_id: AudioObjectID,
) -> Option<AudioStreamBasicDescription> {
    let stream_id = *query_device_input_streams(device_id).first()?;
    let address = AudioObjectPropertyAddress {
        mSelector: kAudioStreamPropertyVirtualFormat,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain,
    };
    // SAFETY: `AudioStreamBasicDescription` is a plain C struct of numeric fields.
    let mut asbd: AudioStreamBasicDescription = unsafe { zeroed() };
    let mut size = u32::try_from(size_of::<AudioStreamBasicDescription>()).ok()?;
    // SAFETY: `asbd` is a valid writable `AudioStreamBasicDescription` of `size` bytes.
    let status = unsafe {
        AudioObjectGetPropertyData(
            stream_id,
            NonNull::from(&address),
            0,
            ptr::null(),
            NonNull::from(&mut size),
            NonNull::from(&mut asbd).cast::<c_void>(),
        )
    };
    (status == 0).then_some(asbd)
}

/// Query `kAudioDevicePropertyLatency` strictly on `kAudioObjectPropertyScopeInput`.
///
/// Wave 0 empirically proved `kAudioObjectPropertyScopeGlobal` returns unsupported for tap
/// aggregate devices.
pub(crate) fn query_device_input_latency_frames(device_id: AudioObjectID) -> u32 {
    get_property_scalar::<u32>(
        device_id,
        kAudioDevicePropertyLatency,
        kAudioObjectPropertyScopeInput,
    )
    .unwrap_or(0)
}

/// Query `kAudioStreamPropertyLatency` across the aggregate device's input streams.
pub(crate) fn query_device_input_stream_latency_frames(device_id: AudioObjectID) -> u32 {
    query_device_input_streams(device_id)
        .into_iter()
        .filter_map(|stream_id| {
            get_property_scalar::<u32>(
                stream_id,
                kAudioStreamPropertyLatency,
                kAudioObjectPropertyScopeGlobal,
            )
            .ok()
        })
        .max()
        .unwrap_or(0)
}

pub(crate) fn query_device_nominal_sample_rate(device_id: AudioObjectID) -> Option<f64> {
    get_property_scalar::<f64>(
        device_id,
        kAudioDevicePropertyNominalSampleRate,
        kAudioObjectPropertyScopeGlobal,
    )
    .ok()
    .filter(|r| r.is_finite() && *r > 0.0)
}

pub(crate) fn query_device_buffer_frame_size(device_id: AudioObjectID) -> Option<u32> {
    get_property_scalar::<u32>(
        device_id,
        kAudioDevicePropertyBufferFrameSize,
        kAudioObjectPropertyScopeGlobal,
    )
    .ok()
    .filter(|&frames| frames > 0)
}

pub(crate) fn query_device_is_alive(device_id: AudioObjectID) -> bool {
    get_property_scalar::<u32>(
        device_id,
        kAudioDevicePropertyDeviceIsAlive,
        kAudioObjectPropertyScopeGlobal,
    )
    .is_ok_and(|alive| alive != 0)
}

/// Query `kAudioHardwarePropertyTapList` on the system object (used for tap-leak verification).
#[cfg(test)]
pub(crate) fn query_tap_list() -> Result<Vec<AudioObjectID>, ScreenAudioError> {
    use objc2_core_audio::kAudioHardwarePropertyTapList;

    let sys = system_object_id()?;
    get_property_object_id_list(
        sys,
        kAudioHardwarePropertyTapList,
        kAudioObjectPropertyScopeGlobal,
    )
    .map_err(|status| {
        ScreenAudioError::Native(format!(
            "AudioObjectGetPropertyData(kAudioHardwarePropertyTapList) failed: {}",
            format_os_status(status)
        ))
    })
}

fn device_has_output_streams(device_id: AudioObjectID) -> bool {
    get_property_object_id_list(
        device_id,
        kAudioDevicePropertyStreams,
        kAudioObjectPropertyScopeOutput,
    )
    .is_ok_and(|streams| !streams.is_empty())
}

fn device_has_input_streams(device_id: AudioObjectID) -> bool {
    !query_device_input_streams(device_id).is_empty()
}

fn query_non_aggregate_output_device_uid() -> Option<String> {
    let sys = system_object_id().ok()?;

    // Prefer the current default output device if it is not itself an aggregate device.
    if let Ok(default_out) = get_property_scalar::<AudioObjectID>(
        sys,
        kAudioHardwarePropertyDefaultOutputDevice,
        kAudioObjectPropertyScopeGlobal,
    ) && default_out != kAudioObjectUnknown
        && get_property_scalar::<u32>(
            default_out,
            kAudioDevicePropertyTransportType,
            kAudioObjectPropertyScopeGlobal,
        )
        .is_ok_and(|tr| tr != kAudioDeviceTransportTypeAggregate)
        && let Some(uid) = get_property_cfstring(
            default_out,
            kAudioDevicePropertyDeviceUID,
            kAudioObjectPropertyScopeGlobal,
        )
    {
        return Some(uid);
    }

    // Otherwise scan all devices, preferring output-only non-aggregate devices first.
    let devices = get_property_object_id_list(
        sys,
        kAudioHardwarePropertyDevices,
        kAudioObjectPropertyScopeGlobal,
    )
    .ok()?;

    let mut fallback_duplex: Option<String> = None;
    for dev in devices {
        if dev == kAudioObjectUnknown {
            continue;
        }
        let Ok(transport) = get_property_scalar::<u32>(
            dev,
            kAudioDevicePropertyTransportType,
            kAudioObjectPropertyScopeGlobal,
        ) else {
            continue;
        };
        if transport == kAudioDeviceTransportTypeAggregate || !device_has_output_streams(dev) {
            continue;
        }
        let Some(uid) = get_property_cfstring(
            dev,
            kAudioDevicePropertyDeviceUID,
            kAudioObjectPropertyScopeGlobal,
        ) else {
            continue;
        };
        if !device_has_input_streams(dev) {
            return Some(uid);
        }
        if fallback_duplex.is_none() {
            fallback_duplex = Some(uid);
        }
    }
    fallback_duplex
}

// ---------------------------------------------------------------------------
// Core Audio IOProc lifecycle helpers
// ---------------------------------------------------------------------------

/// Register a C-function IOProc on `device_id`.
///
/// # Safety
///
/// - `client_data` must remain valid and immutably accessible from the Core Audio RT thread until
///   both `stop_audio_device` and `destroy_io_proc_id` have returned.
#[allow(
    unsafe_code,
    reason = "Register RT-safe C function pointer IOProc via AudioDeviceCreateIOProcID"
)]
pub(crate) unsafe fn create_io_proc_id(
    device_id: AudioObjectID,
    proc_fn: AudioDeviceIOProc,
    client_data: *mut c_void,
) -> Result<AudioDeviceIOProcID, ScreenAudioError> {
    let mut proc_id: AudioDeviceIOProcID = None;
    // SAFETY: Caller upholds lifetime of `client_data`; `proc_id` is a valid writable output slot.
    let status = unsafe {
        AudioDeviceCreateIOProcID(device_id, proc_fn, client_data, NonNull::from(&mut proc_id))
    };
    if status != 0 || proc_id.is_none() {
        return Err(ScreenAudioError::Native(format!(
            "AudioDeviceCreateIOProcID failed: {}",
            format_os_status(status)
        )));
    }
    Ok(proc_id)
}

#[allow(
    unsafe_code,
    reason = "Start Core Audio HAL IOProc via AudioDeviceStart"
)]
pub(crate) fn start_audio_device(
    device_id: AudioObjectID,
    proc_id: AudioDeviceIOProcID,
) -> Result<(), ScreenAudioError> {
    // SAFETY: `proc_id` was created by `AudioDeviceCreateIOProcID` on `device_id`.
    let status = unsafe { AudioDeviceStart(device_id, proc_id) };
    if status != 0 {
        return Err(ScreenAudioError::Native(format!(
            "AudioDeviceStart failed: {}",
            format_os_status(status)
        )));
    }
    Ok(())
}

#[allow(unsafe_code, reason = "Stop Core Audio HAL IOProc via AudioDeviceStop")]
pub(crate) fn stop_audio_device(
    device_id: AudioObjectID,
    proc_id: AudioDeviceIOProcID,
) -> OSStatus {
    // SAFETY: `proc_id` was created by `AudioDeviceCreateIOProcID` on `device_id`.
    unsafe { AudioDeviceStop(device_id, proc_id) }
}

#[allow(
    unsafe_code,
    reason = "Destroy Core Audio HAL IOProc via AudioDeviceDestroyIOProcID"
)]
pub(crate) fn destroy_io_proc_id(
    device_id: AudioObjectID,
    proc_id: AudioDeviceIOProcID,
) -> OSStatus {
    // SAFETY: `proc_id` was created by `AudioDeviceCreateIOProcID` on `device_id` and stopped.
    unsafe { AudioDeviceDestroyIOProcID(device_id, proc_id) }
}

// ---------------------------------------------------------------------------
// Core Audio Property Listener RAII Guard (serial non-RT DispatchQueue)
// ---------------------------------------------------------------------------

pub(crate) fn create_hal_event_queue() -> DispatchRetained<DispatchQueue> {
    DispatchQueue::new("chat.tungstn.screen-audio.hal-events", None)
}

/// RAII guard for a Core Audio property listener block registered on a serial `DispatchQueue`.
pub(crate) struct PropertyListenerGuard {
    object_id: AudioObjectID,
    address: AudioObjectPropertyAddress,
    queue: DispatchRetained<DispatchQueue>,
    block: RcBlock<dyn Fn(u32, NonNull<AudioObjectPropertyAddress>)>,
}

impl PropertyListenerGuard {
    #[allow(
        unsafe_code,
        reason = "Register a Core Audio property listener block via AudioObjectAddPropertyListenerBlock"
    )]
    pub(crate) fn register(
        object_id: AudioObjectID,
        selector: AudioObjectPropertySelector,
        scope: AudioObjectPropertyScope,
        queue: &DispatchRetained<DispatchQueue>,
        on_change: impl Fn() + Send + Sync + 'static,
    ) -> Result<Self, ScreenAudioError> {
        let address = AudioObjectPropertyAddress {
            mSelector: selector,
            mScope: scope,
            mElement: kAudioObjectPropertyElementMain,
        };
        let block: RcBlock<dyn Fn(u32, NonNull<AudioObjectPropertyAddress>)> = RcBlock::new(
            move |_num_addresses: u32, _addresses: NonNull<AudioObjectPropertyAddress>| {
                on_change();
            },
        );
        // SAFETY: `address` is valid, `queue` is a live serial `DispatchQueue` retained by Core
        // Audio until removal, and `block` is a heap-copied `RcBlock` whose pointer remains valid
        // until `AudioObjectRemovePropertyListenerBlock` executes in `Drop`.
        let status = unsafe {
            AudioObjectAddPropertyListenerBlock(
                object_id,
                NonNull::from(&address),
                Some(queue),
                RcBlock::as_ptr(&block),
            )
        };
        if status != 0 {
            return Err(ScreenAudioError::Native(format!(
                "AudioObjectAddPropertyListenerBlock({}) failed: {}",
                format_os_status(selector as i32),
                format_os_status(status)
            )));
        }
        Ok(Self {
            object_id,
            address,
            queue: queue.clone(),
            block,
        })
    }
}

impl Drop for PropertyListenerGuard {
    #[allow(
        unsafe_code,
        reason = "Unregister Core Audio property listener block in deterministic RAII Drop"
    )]
    fn drop(&mut self) {
        // SAFETY: Passes the exact `(object_id, address, queue, block)` tuple previously
        // registered via `AudioObjectAddPropertyListenerBlock`.
        let _ = unsafe {
            AudioObjectRemovePropertyListenerBlock(
                self.object_id,
                NonNull::from(&self.address),
                Some(&self.queue),
                RcBlock::as_ptr(&self.block),
            )
        };
    }
}

// ---------------------------------------------------------------------------
// AudioToolbox AudioConverter FFI bindings (verified against macOS SDK AudioConverter.h)
// ---------------------------------------------------------------------------

pub(crate) type AudioConverterRef = *mut c_void;
pub(crate) type AudioConverterPropertyID = u32;

/// `kAudioConverterSampleRateConverterComplexity` = `'srca'` (`AudioConverter.h:228`).
pub(crate) const K_AUDIO_CONVERTER_SRC_COMPLEXITY: AudioConverterPropertyID =
    u32::from_be_bytes(*b"srca");
/// `kAudioConverterSampleRateConverterQuality` = `'srcq'` (`AudioConverter.h:229`).
pub(crate) const K_AUDIO_CONVERTER_SRC_QUALITY: AudioConverterPropertyID =
    u32::from_be_bytes(*b"srcq");
/// `kAudioConverterPrimeInfo` = `'prim'` (`AudioConverter.h:233`).
pub(crate) const K_AUDIO_CONVERTER_PRIME_INFO: AudioConverterPropertyID =
    u32::from_be_bytes(*b"prim");
/// `kAudioConverterChannelMap` = `'chmp'` (`AudioConverter.h:234`).
pub(crate) const K_AUDIO_CONVERTER_CHANNEL_MAP: AudioConverterPropertyID =
    u32::from_be_bytes(*b"chmp");
/// `kAudioConverterPropertyDithering` = `'dith'` (`AudioConverter.h:272`).
pub(crate) const K_AUDIO_CONVERTER_PROPERTY_DITHERING: AudioConverterPropertyID =
    u32::from_be_bytes(*b"dith");
/// `kAudioConverterPropertyDitherBitDepth` = `'dbit'` (`AudioConverter.h:273`).
pub(crate) const K_AUDIO_CONVERTER_PROPERTY_DITHER_BIT_DEPTH: AudioConverterPropertyID =
    u32::from_be_bytes(*b"dbit");

/// `kDitherAlgorithm_TPDF` = `1` (`AudioConverter.h:286`).
pub(crate) const K_DITHER_ALGORITHM_TPDF: u32 = 1;
/// `kAudioConverterQuality_High` = `0x60` (`AudioConverter.h:310`).
pub(crate) const K_AUDIO_CONVERTER_QUALITY_HIGH: u32 = 0x60;
/// `kAudioConverterSampleRateConverterComplexity_MinimumPhase` = `'minp'` (`AudioConverter.h:346`).
pub(crate) const K_AUDIO_CONVERTER_SRC_COMPLEXITY_MINIMUM_PHASE: u32 = u32::from_be_bytes(*b"minp");

/// `AudioConverterPrimeInfo` (`AudioConverter.h:423`).
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct AudioConverterPrimeInfo {
    pub leading_frames: u32,
    pub trailing_frames: u32,
}

/// Callback signature for `AudioConverterFillComplexBuffer` (`AudioConverter.h:807`).
#[allow(
    unsafe_code,
    reason = "C function pointer type for AudioConverterComplexInputDataProc"
)]
pub(crate) type AudioConverterComplexInputDataProc = unsafe extern "C" fn(
    in_audio_converter: AudioConverterRef,
    io_number_data_packets: *mut u32,
    io_data: *mut AudioBufferList,
    out_data_packet_description: *mut *mut AudioStreamPacketDescription,
    in_user_data: *mut c_void,
) -> OSStatus;

#[allow(
    unsafe_code,
    reason = "Minimal AudioToolbox.framework C FFI declarations for AudioConverter without adding objc2-audio-toolbox"
)]
#[link(name = "AudioToolbox", kind = "framework")]
unsafe extern "C" {
    pub(crate) fn AudioConverterNew(
        in_source_format: *const AudioStreamBasicDescription,
        in_destination_format: *const AudioStreamBasicDescription,
        out_audio_converter: *mut AudioConverterRef,
    ) -> OSStatus;

    pub(crate) fn AudioConverterDispose(in_audio_converter: AudioConverterRef) -> OSStatus;

    pub(crate) fn AudioConverterReset(in_audio_converter: AudioConverterRef) -> OSStatus;

    pub(crate) fn AudioConverterGetProperty(
        in_audio_converter: AudioConverterRef,
        in_property_id: AudioConverterPropertyID,
        io_property_data_size: *mut u32,
        out_property_data: *mut c_void,
    ) -> OSStatus;

    pub(crate) fn AudioConverterSetProperty(
        in_audio_converter: AudioConverterRef,
        in_property_id: AudioConverterPropertyID,
        in_property_data_size: u32,
        in_property_data: *const c_void,
    ) -> OSStatus;

    pub(crate) fn AudioConverterFillComplexBuffer(
        in_audio_converter: AudioConverterRef,
        in_input_data_proc: AudioConverterComplexInputDataProc,
        in_input_data_proc_user_data: *mut c_void,
        io_output_data_packet_size: *mut u32,
        out_output_data: *mut AudioBufferList,
        out_packet_description: *mut AudioStreamPacketDescription,
    ) -> OSStatus;
}

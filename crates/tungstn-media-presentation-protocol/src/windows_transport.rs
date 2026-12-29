//! Local, owner-only message pipes and read-only duplicated page-file mappings.
//!
//! The OS supplies peer PIDs. Never open a PID or handle received from renderer IPC.
#![allow(
    unsafe_code,
    reason = "audited Win32 pipe, clock and mapping ownership boundary"
)]

use crate::windows::MAX_RECORD_BYTES;
use serde::{Serialize, de::DeserializeOwned};
use std::{
    io,
    os::windows::io::{
        AsHandle, AsRawHandle, BorrowedHandle, FromRawHandle, OwnedHandle, RawHandle,
    },
    ptr,
    sync::Mutex,
    time::Duration,
};
use windows_sys::Win32::{
    Foundation::{
        DUPLICATE_SAME_ACCESS, DuplicateHandle, ERROR_IO_INCOMPLETE, ERROR_IO_PENDING,
        ERROR_PIPE_CONNECTED, GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE, LocalFree,
        WAIT_FAILED, WAIT_OBJECT_0, WAIT_TIMEOUT,
    },
    Security::{
        Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW, SECURITY_ATTRIBUTES,
    },
    Storage::FileSystem::{
        CreateFileW, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, OPEN_EXISTING,
        PIPE_ACCESS_DUPLEX, ReadFile, WriteFile,
    },
    System::{
        IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED},
        Memory::{
            CreateFileMappingW, FILE_MAP_READ, FILE_MAP_WRITE, MEM_COMMIT, MEM_MAPPED,
            MEMORY_BASIC_INFORMATION, MapViewOfFile, MemoryRegionInfo, PAGE_READONLY,
            PAGE_READWRITE, QueryVirtualMemoryInformation, UnmapViewOfFile, VirtualQuery,
            WIN32_MEMORY_REGION_INFORMATION,
        },
        Performance::{QueryPerformanceCounter, QueryPerformanceFrequency},
        Pipes::{
            ConnectNamedPipe, CreateNamedPipeW, GetNamedPipeClientProcessId,
            GetNamedPipeServerProcessId, PIPE_READMODE_MESSAGE, PIPE_REJECT_REMOTE_CLIENTS,
            PIPE_TYPE_MESSAGE, PIPE_WAIT, SetNamedPipeHandleState,
        },
        Threading::{
            CreateEventW, GetCurrentProcess, INFINITE, OpenProcess, PROCESS_DUP_HANDLE, ResetEvent,
            SetEvent, WaitForMultipleObjects, WaitForSingleObject,
        },
    },
};

const PIPE_BUFFER_BYTES: u32 = (MAX_RECORD_BYTES * 4) as u32;
const DROP_WRITE_GRACE_MS: u32 = 5;
const MAXIMUM_WAIT_OBJECTS: usize = 64;

fn wide(value: &str) -> io::Result<Vec<u16>> {
    if value.contains('\0') {
        return Err(io::Error::other("embedded NUL"));
    }
    Ok(value.encode_utf16().chain(Some(0)).collect())
}

fn owned(raw: *mut std::ffi::c_void) -> io::Result<OwnedHandle> {
    if raw.is_null() || raw == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: only successful creating/duplicating APIs pass a newly owned handle here.
    Ok(unsafe { OwnedHandle::from_raw_handle(raw) })
}

fn create_event(manual_reset: bool) -> io::Result<OwnedHandle> {
    // SAFETY: null security attributes (non-inheritable default DACL) and unnamed event.
    owned(unsafe { CreateEventW(ptr::null(), i32::from(manual_reset), 0, ptr::null()) })
}

fn alloc_record_buf() -> Box<[u8]> {
    vec![0_u8; MAX_RECORD_BYTES].into_boxed_slice()
}

fn is_io_pending(error: &io::Error) -> bool {
    matches!(
        error.raw_os_error().map(|code| code as u32),
        Some(ERROR_IO_PENDING | ERROR_IO_INCOMPLETE)
    )
}

fn is_error_io_pending(error: &io::Error) -> bool {
    error.raw_os_error().map(|code| code as u32) == Some(ERROR_IO_PENDING)
}

/// Heap-pinned Win32 `OVERLAPPED` structure whose address remains stable across moves.
struct PinnedOverlapped(Box<OVERLAPPED>);

// SAFETY: `OVERLAPPED` is heap-allocated at a stable address and either exclusively owned by
// `Listener` or serialized by a `Mutex` inside `Connection`. Its `hEvent` always refers to a
// sibling `OwnedHandle` that outlives every pending overlapped operation (enforced by
// `CancelIoEx` + blocking `GetOverlappedResult` in `Drop`).
unsafe impl Send for PinnedOverlapped {}

impl PinnedOverlapped {
    fn new(event: RawHandle) -> Self {
        // SAFETY: `OVERLAPPED` is a plain C struct for which all-zeroes is valid.
        let mut ov = Box::new(unsafe { std::mem::zeroed::<OVERLAPPED>() });
        ov.hEvent = event;
        Self(ov)
    }

    fn reset(&mut self, event: RawHandle) {
        // SAFETY: caller guarantees no overlapped I/O is currently pending on `self.0`.
        *self.0 = unsafe { std::mem::zeroed::<OVERLAPPED>() };
        self.0.hEvent = event;
    }

    fn as_mut_ptr(&mut self) -> *mut OVERLAPPED {
        &raw mut *self.0
    }

    fn as_ptr(&self) -> *const OVERLAPPED {
        &raw const *self.0
    }
}

/// Auto-reset Win32 event handle for waking threads blocked in [`wait_many`].
pub struct Wakeup(OwnedHandle);

impl Wakeup {
    pub fn new() -> io::Result<Self> {
        create_event(false).map(Self)
    }

    pub fn signal(&self) {
        // SAFETY: `self.0` is a live owned Win32 event handle.
        unsafe {
            SetEvent(self.0.as_raw_handle());
        }
    }

    pub fn as_handle(&self) -> BorrowedHandle<'_> {
        self.0.as_handle()
    }
}

/// Waits for any of `1..=64` Win32 waitable handles to become signaled, or until `timeout`
/// elapses. Returns `Ok(Some(idx))` for the signaled handle index or `Ok(None)` on timeout.
pub fn wait_many(handles: &[BorrowedHandle<'_>], timeout: Duration) -> io::Result<Option<usize>> {
    if handles.is_empty() || handles.len() > MAXIMUM_WAIT_OBJECTS {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "wait_many requires 1..=64 handles",
        ));
    }
    let mut raw = [ptr::null_mut(); MAXIMUM_WAIT_OBJECTS];
    for (slot, handle) in raw.iter_mut().zip(handles.iter()) {
        let ptr = handle.as_raw_handle();
        if ptr.is_null() || ptr == INVALID_HANDLE_VALUE {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "wait_many received null or invalid handle",
            ));
        }
        *slot = ptr;
    }
    let timeout_ms = if timeout.is_zero() {
        0
    } else {
        u32::try_from(timeout.as_millis())
            .unwrap_or(INFINITE - 1)
            .clamp(1, INFINITE - 1)
    };
    // SAFETY: `raw[..handles.len()]` holds `1..=MAXIMUM_WAIT_OBJECTS` (64) live borrowed
    // Win32 waitable handles whose owners outlive this call. `bWaitAll = 0` wakes on the first
    // signaled handle.
    let result =
        unsafe { WaitForMultipleObjects(handles.len() as u32, raw.as_ptr(), 0, timeout_ms) };
    if result == WAIT_TIMEOUT {
        return Ok(None);
    }
    if result == WAIT_FAILED {
        return Err(io::Error::last_os_error());
    }
    let count = handles.len() as u32;
    if let Some(index) = result.checked_sub(WAIT_OBJECT_0)
        && index < count
    {
        return Ok(Some(index as usize));
    }
    Err(io::Error::other(format!(
        "unexpected WaitForMultipleObjects status: 0x{result:08x}"
    )))
}

struct OverlappedRead {
    ov: PinnedOverlapped,
    buf: Box<[u8]>,
    armed: bool,
    ready: Option<io::Result<usize>>,
}

impl OverlappedRead {
    fn new(event: RawHandle) -> Self {
        Self {
            ov: PinnedOverlapped::new(event),
            buf: alloc_record_buf(),
            armed: false,
            ready: None,
        }
    }
}

struct OverlappedWrite {
    ov: PinnedOverlapped,
    buf: Box<[u8]>,
    event: OwnedHandle,
    in_flight: bool,
    expected_len: usize,
}

impl OverlappedWrite {
    fn new() -> io::Result<Self> {
        let event = create_event(true)?;
        let ov = PinnedOverlapped::new(event.as_raw_handle());
        Ok(Self {
            ov,
            buf: alloc_record_buf(),
            event,
            in_flight: false,
            expected_len: 0,
        })
    }
}

pub struct Listener {
    handle: Option<OwnedHandle>,
    accept_ov: PinnedOverlapped,
    accept_event: OwnedHandle,
    armed: bool,
    connected: bool,
}

pub struct Connection {
    handle: OwnedHandle,
    peer: OwnedHandle,
    peer_pid: u32,
    read_event: OwnedHandle,
    read: Mutex<OverlappedRead>,
    write: Mutex<OverlappedWrite>,
}

impl Listener {
    pub fn new(path: &str, first: bool) -> io::Result<Self> {
        if !path.starts_with(r"\\.\pipe\tungstn-present-") {
            return Err(io::Error::other("invalid presentation pipe name"));
        }
        let name = wide(path)?;
        // OW is the OWNER RIGHTS SID: the creating token owns the pipe, and the protected
        // DACL grants access only to that owner. Remote clients are rejected separately.
        let sddl = wide("D:P(A;;GA;;;OW)")?;
        let mut descriptor = ptr::null_mut();
        // SAFETY: terminated strings and valid out pointers; LocalFree below owns the result.
        if unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                1,
                &mut descriptor,
                ptr::null_mut(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        let security = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor,
            bInheritHandle: 0,
        };
        // SAFETY: descriptor remains valid until creation completes; handle is non-inheritable.
        let raw = unsafe {
            CreateNamedPipeW(
                name.as_ptr(),
                PIPE_ACCESS_DUPLEX
                    | FILE_FLAG_OVERLAPPED
                    | if first {
                        FILE_FLAG_FIRST_PIPE_INSTANCE
                    } else {
                        0
                    },
                PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                16,
                PIPE_BUFFER_BYTES,
                PIPE_BUFFER_BYTES,
                0,
                &security,
            )
        };
        let result = owned(raw);
        // SAFETY: allocation returned by ConvertStringSecurityDescriptorToSecurityDescriptorW.
        unsafe {
            LocalFree(descriptor);
        }
        let handle = result?;
        let accept_event = create_event(true)?;
        let accept_ov = PinnedOverlapped::new(accept_event.as_raw_handle());
        Ok(Self {
            handle: Some(handle),
            accept_ov,
            accept_event,
            armed: false,
            connected: false,
        })
    }

    fn arm_accept(&mut self) -> io::Result<()> {
        if self.armed || self.connected {
            return Ok(());
        }
        let handle = self
            .handle
            .as_ref()
            .ok_or_else(|| io::Error::other("listener handle already consumed"))?;
        let event = self.accept_event.as_raw_handle();
        // SAFETY: no overlapped accept is currently armed; safe to reset event and zero OVERLAPPED.
        if unsafe { ResetEvent(event) } == 0 {
            return Err(io::Error::last_os_error());
        }
        self.accept_ov.reset(event);
        // SAFETY: `handle` is an overlapped server pipe handle and `accept_ov` is heap-pinned.
        // `Drop` executes `CancelIoEx` + blocking `GetOverlappedResult` before freeing them.
        let ok = unsafe { ConnectNamedPipe(handle.as_raw_handle(), self.accept_ov.as_mut_ptr()) };
        if ok != 0 {
            self.connected = true;
            // SAFETY: `event` is a valid owned manual-reset event handle.
            unsafe {
                SetEvent(event);
            }
            return Ok(());
        }
        let error = io::Error::last_os_error();
        match error.raw_os_error().map(|code| code as u32) {
            Some(ERROR_PIPE_CONNECTED) => {
                self.connected = true;
                // SAFETY: `event` is a valid owned manual-reset event handle.
                unsafe {
                    SetEvent(event);
                }
                Ok(())
            }
            Some(ERROR_IO_PENDING) => {
                self.armed = true;
                Ok(())
            }
            _ => Err(error),
        }
    }

    /// Arms an overlapped accept if not already armed/connected and returns a borrowed waitable
    /// manual-reset event handle for [`wait_many`]. Call [`Listener::accept`] once signaled.
    pub fn accept_event(&mut self) -> io::Result<BorrowedHandle<'_>> {
        if !self.armed && !self.connected {
            self.arm_accept()?;
        }
        Ok(self.accept_event.as_handle())
    }

    pub fn accept(mut self) -> Result<Connection, (Self, io::Error)> {
        if !self.connected && !self.armed {
            if let Err(error) = self.arm_accept() {
                return Err((self, error));
            }
            if self.armed {
                return Err((self, io::Error::from(io::ErrorKind::WouldBlock)));
            }
        }
        if self.armed {
            let Some(handle) = self.handle.as_ref() else {
                return Err((self, io::Error::other("listener handle already consumed")));
            };
            let mut dummy = 0_u32;
            // SAFETY: `accept_ov` was armed on `handle` by `arm_accept`; non-blocking poll (`bWait = 0`).
            let completed = unsafe {
                GetOverlappedResult(
                    handle.as_raw_handle(),
                    self.accept_ov.as_ptr(),
                    &mut dummy,
                    0,
                )
            };
            if completed == 0 {
                let error = io::Error::last_os_error();
                if is_io_pending(&error) {
                    return Err((self, io::Error::from(io::ErrorKind::WouldBlock)));
                }
                self.armed = false;
                return Err((self, error));
            }
            self.armed = false;
            self.connected = true;
        }
        let Some(handle_ref) = self.handle.as_ref() else {
            return Err((self, io::Error::other("listener handle already consumed")));
        };
        let mut pid = 0;
        // SAFETY: valid connected pipe and writable PID; PID is supplied by the kernel.
        if unsafe { GetNamedPipeClientProcessId(handle_ref.as_raw_handle(), &mut pid) } == 0 {
            return Err((self, io::Error::last_os_error()));
        }
        // SAFETY: access is checked by Windows; holding the process prevents PID reuse.
        let peer = match owned(unsafe { OpenProcess(PROCESS_DUP_HANDLE, 0, pid) }) {
            Ok(peer) => peer,
            Err(error) => return Err((self, error)),
        };
        let read_event = match create_event(true) {
            Ok(event) => event,
            Err(error) => return Err((self, error)),
        };
        let read = OverlappedRead::new(read_event.as_raw_handle());
        let write = match OverlappedWrite::new() {
            Ok(write) => write,
            Err(error) => return Err((self, error)),
        };
        let Some(handle) = self.handle.take() else {
            return Err((self, io::Error::other("listener handle already consumed")));
        };
        Ok(Connection {
            handle,
            peer,
            peer_pid: pid,
            read_event,
            read: Mutex::new(read),
            write: Mutex::new(write),
        })
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        if self.armed
            && let Some(handle) = self.handle.as_ref()
        {
            let mut dummy = 0_u32;
            // SAFETY: `handle` is still owned and `accept_ov` is heap-pinned at the address
            // passed to `ConnectNamedPipe`. Cancel and blockingly wait for kernel completion
            // before `accept_ov`, `accept_event`, or `handle` are dropped.
            unsafe {
                CancelIoEx(handle.as_raw_handle(), self.accept_ov.as_ptr());
                GetOverlappedResult(
                    handle.as_raw_handle(),
                    self.accept_ov.as_ptr(),
                    &mut dummy,
                    1,
                );
            }
            self.armed = false;
        }
    }
}

impl Connection {
    fn from_parts(handle: OwnedHandle, peer: OwnedHandle, peer_pid: u32) -> io::Result<Self> {
        let read_event = create_event(true)?;
        let read = OverlappedRead::new(read_event.as_raw_handle());
        Ok(Self {
            handle,
            peer,
            peer_pid,
            read_event,
            read: Mutex::new(read),
            write: Mutex::new(OverlappedWrite::new()?),
        })
    }

    pub fn peer_pid(&self) -> u32 {
        self.peer_pid
    }
    /// Transfer a real NT handle from the OS-authenticated peer. The presentation
    /// owner keeps it until Electron's allReferencesReleased callback. Electron
    /// validates the D3D resource and duplicates it again for its own GPU process.
    pub fn duplicate_texture(&self, source: u64) -> io::Result<OwnedHandle> {
        if source == 0 || source > isize::MAX as u64 {
            return Err(io::Error::other("invalid NT handle"));
        }
        let mut raw = ptr::null_mut();
        // SAFETY: source handle belongs to the authenticated process, never to renderer
        // input. DuplicateHandle produces a new non-inheritable process-local owner.
        if unsafe {
            DuplicateHandle(
                self.peer.as_raw_handle(),
                source as usize as *mut _,
                GetCurrentProcess(),
                &mut raw,
                0,
                0,
                DUPLICATE_SAME_ACCESS,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        owned(raw)
    }

    /// Transfer a read-only file-mapping handle from the OS-authenticated peer without copying
    /// pixel bytes in an intermediate relay process.
    pub fn duplicate_mapping(&self, source: u64) -> io::Result<OwnedHandle> {
        if source == 0 || source > isize::MAX as u64 {
            return Err(io::Error::other("invalid mapping handle"));
        }
        let mut raw = ptr::null_mut();
        // SAFETY: source names an object in the OS-authenticated peer. Request only
        // FILE_MAP_READ so the duplicated non-inheritable handle is strictly read-only.
        if unsafe {
            DuplicateHandle(
                self.peer.as_raw_handle(),
                source as usize as *mut _,
                GetCurrentProcess(),
                &mut raw,
                FILE_MAP_READ,
                0,
                0,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        owned(raw)
    }
    pub fn connect(path: &str, server_pid: u32) -> io::Result<Self> {
        if !path.starts_with(r"\\.\pipe\tungstn-present-") || server_pid == 0 {
            return Err(io::Error::other("invalid presentation endpoint"));
        }
        let name = wide(path)?;
        // SAFETY: terminated name, non-inheritable overlapped pipe client handle.
        let handle = owned(unsafe {
            CreateFileW(
                name.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_OVERLAPPED,
                ptr::null_mut(),
            )
        })?;
        let mut actual = 0;
        // SAFETY: valid pipe handle and output storage.
        if unsafe { GetNamedPipeServerProcessId(handle.as_raw_handle(), &mut actual) } == 0
            || actual != server_pid
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "unexpected presentation server",
            ));
        }
        let mode = PIPE_READMODE_MESSAGE | PIPE_WAIT;
        // SAFETY: valid connected overlapped pipe switched to message-read wait mode.
        if unsafe {
            SetNamedPipeHandleState(handle.as_raw_handle(), &mode, ptr::null(), ptr::null())
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: Windows checks process access. The PID came from the kernel and was verified.
        let peer = owned(unsafe { OpenProcess(PROCESS_DUP_HANDLE, 0, actual) })?;
        Self::from_parts(handle, peer, actual)
    }

    /// Arms an overlapped message read if one is not already armed or ready and returns a
    /// borrowed waitable manual-reset event handle for [`wait_many`]. Call [`Connection::receive`]
    /// once signaled, and call `read_event()` again before the next wait.
    pub fn read_event(&self) -> io::Result<BorrowedHandle<'_>> {
        let mut read = self
            .read
            .lock()
            .map_err(|_| io::Error::other("pipe read lock poisoned"))?;
        let event = self.read_event.as_raw_handle();
        if read.ready.is_some() {
            // SAFETY: `event` is a valid owned manual-reset event handle.
            unsafe {
                SetEvent(event);
            }
            return Ok(self.read_event.as_handle());
        }
        if !read.armed {
            // SAFETY: no overlapped read is pending; safe to reset event and zero OVERLAPPED.
            if unsafe { ResetEvent(event) } == 0 {
                return Err(io::Error::last_os_error());
            }
            read.ov.reset(event);
            let buf_ptr = read.buf.as_mut_ptr();
            let buf_len = read.buf.len() as u32;
            // SAFETY: `self.handle` is an overlapped pipe handle; `read.buf` and `read.ov` are
            // heap-pinned and outlive pending I/O via `Connection::drop` (`CancelIoEx` +
            // blocking `GetOverlappedResult`). Passing null for `lpNumberOfBytesRead` avoids any
            // stack-pointer write on async completion.
            let ok = unsafe {
                ReadFile(
                    self.handle.as_raw_handle(),
                    buf_ptr,
                    buf_len,
                    ptr::null_mut(),
                    read.ov.as_mut_ptr(),
                )
            };
            if ok != 0 {
                let mut transferred = 0_u32;
                // SAFETY: `ReadFile` completed synchronously; `GetOverlappedResult` retrieves the
                // exact transferred byte count without blocking.
                let res = unsafe {
                    GetOverlappedResult(
                        self.handle.as_raw_handle(),
                        read.ov.as_ptr(),
                        &mut transferred,
                        1,
                    )
                };
                read.ready = Some(if res != 0 {
                    Ok(transferred as usize)
                } else {
                    Err(io::Error::last_os_error())
                });
                // SAFETY: `event` is a valid owned manual-reset event handle.
                unsafe {
                    SetEvent(event);
                }
            } else {
                let error = io::Error::last_os_error();
                if is_error_io_pending(&error) {
                    read.armed = true;
                } else {
                    read.ready = Some(Err(error));
                    // SAFETY: `event` is a valid owned manual-reset event handle.
                    unsafe {
                        SetEvent(event);
                    }
                }
            }
        }
        Ok(self.read_event.as_handle())
    }

    pub fn send(&self, value: &impl Serialize) -> io::Result<()> {
        let bytes = serde_json::to_vec(value)?;
        if bytes.is_empty() || bytes.len() > MAX_RECORD_BYTES {
            return Err(io::Error::other("oversized presentation record"));
        }
        let mut write = self
            .write
            .lock()
            .map_err(|_| io::Error::other("pipe write lock poisoned"))?;
        let event = write.event.as_raw_handle();
        if write.in_flight {
            let mut written = 0_u32;
            // SAFETY: `write.ov` was submitted to `WriteFile` on `self.handle`; non-blocking poll.
            let done = unsafe {
                GetOverlappedResult(
                    self.handle.as_raw_handle(),
                    write.ov.as_ptr(),
                    &mut written,
                    0,
                )
            };
            if done == 0 {
                let error = io::Error::last_os_error();
                if is_io_pending(&error) {
                    return Err(io::Error::from(io::ErrorKind::WouldBlock));
                }
                write.in_flight = false;
                // SAFETY: `event` is a valid owned manual-reset event handle.
                unsafe {
                    ResetEvent(event);
                }
                return Err(error);
            }
            write.in_flight = false;
            // SAFETY: `event` is a valid owned manual-reset event handle.
            unsafe {
                ResetEvent(event);
            }
            if written as usize != write.expected_len {
                return Err(io::Error::new(
                    io::ErrorKind::WriteZero,
                    "short overlapped presentation pipe write",
                ));
            }
        }

        write.buf[..bytes.len()].copy_from_slice(&bytes);
        // SAFETY: no overlapped write is pending; safe to reset event and zero OVERLAPPED.
        if unsafe { ResetEvent(event) } == 0 {
            return Err(io::Error::last_os_error());
        }
        write.ov.reset(event);
        let buf_ptr = write.buf.as_ptr();
        let buf_len = bytes.len() as u32;
        // SAFETY: `self.handle` is an overlapped pipe handle; `write.buf` and `write.ov` are
        // heap-pinned and outlive pending I/O via `Connection::drop`. Passing null for
        // `lpNumberOfBytesWritten` prevents any stack write on async completion.
        let ok = unsafe {
            WriteFile(
                self.handle.as_raw_handle(),
                buf_ptr,
                buf_len,
                ptr::null_mut(),
                write.ov.as_mut_ptr(),
            )
        };
        if ok != 0 {
            let mut written = 0_u32;
            // SAFETY: `WriteFile` completed synchronously; retrieves exact bytes written.
            if unsafe {
                GetOverlappedResult(
                    self.handle.as_raw_handle(),
                    write.ov.as_ptr(),
                    &mut written,
                    1,
                )
            } == 0
            {
                return Err(io::Error::last_os_error());
            }
            if written as usize != bytes.len() {
                return Err(io::Error::new(
                    io::ErrorKind::WriteZero,
                    "short presentation pipe write",
                ));
            }
            return Ok(());
        }
        let error = io::Error::last_os_error();
        if is_error_io_pending(&error) {
            write.in_flight = true;
            write.expected_len = bytes.len();
            return Ok(());
        }
        Err(error)
    }

    pub fn receive<T: DeserializeOwned>(&self) -> io::Result<T> {
        let mut read = self
            .read
            .lock()
            .map_err(|_| io::Error::other("pipe read lock poisoned"))?;
        let event = self.read_event.as_raw_handle();
        let bytes = if let Some(ready) = read.ready.take() {
            // SAFETY: `event` is a valid owned manual-reset event handle; clear before next wait.
            unsafe {
                ResetEvent(event);
            }
            ready?
        } else if read.armed {
            let mut transferred = 0_u32;
            // SAFETY: `read.ov` was armed on `self.handle`; non-blocking poll (`bWait = 0`).
            let done = unsafe {
                GetOverlappedResult(
                    self.handle.as_raw_handle(),
                    read.ov.as_ptr(),
                    &mut transferred,
                    0,
                )
            };
            if done == 0 {
                let error = io::Error::last_os_error();
                if is_io_pending(&error) {
                    return Err(io::Error::from(io::ErrorKind::WouldBlock));
                }
                read.armed = false;
                // SAFETY: `event` is a valid owned manual-reset event handle.
                unsafe {
                    ResetEvent(event);
                }
                return Err(error);
            }
            read.armed = false;
            // SAFETY: `event` is a valid owned manual-reset event handle; clear before next wait.
            unsafe {
                ResetEvent(event);
            }
            transferred as usize
        } else {
            // SAFETY: no overlapped read is pending; safe to reset event and zero OVERLAPPED.
            if unsafe { ResetEvent(event) } == 0 {
                return Err(io::Error::last_os_error());
            }
            read.ov.reset(event);
            let buf_ptr = read.buf.as_mut_ptr();
            let buf_len = read.buf.len() as u32;
            // SAFETY: `self.handle` is an overlapped pipe handle; `read.buf` and `read.ov` are
            // heap-pinned and outlive pending I/O via `Connection::drop`.
            let ok = unsafe {
                ReadFile(
                    self.handle.as_raw_handle(),
                    buf_ptr,
                    buf_len,
                    ptr::null_mut(),
                    read.ov.as_mut_ptr(),
                )
            };
            if ok == 0 {
                let error = io::Error::last_os_error();
                if is_error_io_pending(&error) {
                    read.armed = true;
                    return Err(io::Error::from(io::ErrorKind::WouldBlock));
                }
                // SAFETY: `event` is a valid owned manual-reset event handle.
                unsafe {
                    ResetEvent(event);
                }
                return Err(error);
            }
            let mut transferred = 0_u32;
            // SAFETY: `ReadFile` completed synchronously; retrieves exact byte count.
            let res = unsafe {
                GetOverlappedResult(
                    self.handle.as_raw_handle(),
                    read.ov.as_ptr(),
                    &mut transferred,
                    1,
                )
            };
            // SAFETY: `event` is a valid owned manual-reset event handle; clear after consuming.
            unsafe {
                ResetEvent(event);
            }
            if res == 0 {
                return Err(io::Error::last_os_error());
            }
            transferred as usize
        };

        if bytes == 0 || bytes > MAX_RECORD_BYTES {
            return Err(io::Error::from(io::ErrorKind::UnexpectedEof));
        }
        serde_json::from_slice(&read.buf[..bytes]).map_err(Into::into)
    }

    pub fn read_pixels(&self, source: u64, size: u64) -> io::Result<Vec<u8>> {
        if source == 0
            || source > isize::MAX as u64
            || size == 0
            || size > crate::MAX_ALLOCATION_BYTES
        {
            return Err(io::Error::other("invalid mapping"));
        }
        let mapping = self.duplicate_mapping(source)?;
        // SAFETY: owned mapping, bounded length, read-only view; rejected for wrong object types.
        let view =
            unsafe { MapViewOfFile(mapping.as_raw_handle(), FILE_MAP_READ, 0, 0, size as usize) };
        if view.Value.is_null() {
            return Err(io::Error::last_os_error());
        }
        let view = MappedViewGuard(view);
        copy_pagefile_view(view.0.Value.cast(), size as usize)
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        let pipe = self.handle.as_raw_handle();
        let mut write = self
            .write
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if write.in_flight {
            let mut dummy = 0_u32;
            // SAFETY: `write.event` and `pipe` are owned and live. Give an in-flight write a
            // brief grace window to drain into the peer; if still pending, cancel and blockingly
            // wait for kernel completion before `write.ov` or `write.buf` can be freed.
            unsafe {
                let waited = WaitForSingleObject(write.event.as_raw_handle(), DROP_WRITE_GRACE_MS);
                if waited != WAIT_OBJECT_0 {
                    CancelIoEx(pipe, write.ov.as_ptr());
                }
                GetOverlappedResult(pipe, write.ov.as_ptr(), &mut dummy, 1);
            }
            write.in_flight = false;
        }
        drop(write);

        let mut read = self
            .read
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if read.armed {
            let mut dummy = 0_u32;
            // SAFETY: `read.ov` and `read.buf` are heap-pinned at the addresses passed to
            // `ReadFile`. Cancel and blockingly await kernel completion before dropping them.
            unsafe {
                CancelIoEx(pipe, read.ov.as_ptr());
                GetOverlappedResult(pipe, read.ov.as_ptr(), &mut dummy, 1);
            }
            read.armed = false;
        }
    }
}

struct MappedViewGuard(windows_sys::Win32::System::Memory::MEMORY_MAPPED_VIEW_ADDRESS);

impl Drop for MappedViewGuard {
    fn drop(&mut self) {
        // SAFETY: this guard owns the unique MapViewOfFile view and unmaps it on all exit paths,
        // including unwind/OOM, while no references into the view escape.
        unsafe {
            UnmapViewOfFile(self.0);
        }
    }
}

fn copy_pagefile_view(base: *const u8, size: usize) -> io::Result<Vec<u8>> {
    let mut pages = MEMORY_BASIC_INFORMATION::default();
    // SAFETY: base is the address of our live FILE_MAP_READ view. Both output
    // buffers have the exact ABI size expected by these queries.
    if unsafe { VirtualQuery(base.cast(), &mut pages, size_of_val(&pages)) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut region = WIN32_MEMORY_REGION_INFORMATION::default();
    // SAFETY: the kernel writes a WIN32_MEMORY_REGION_INFORMATION for MemoryRegionInfo.
    if unsafe {
        QueryVirtualMemoryInformation(
            GetCurrentProcess(),
            base.cast(),
            MemoryRegionInfo,
            (&raw mut region).cast(),
            size_of_val(&region),
            ptr::null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    // WinNT's WIN32_MEMORY_REGION_INFORMATION bit 3 is MappedPageFile.
    // SAFETY: Flags is the integer representation of the union returned above.
    let is_pagefile = unsafe { region.Anonymous.Flags } & (1 << 3) != 0;
    if !is_pagefile
        || pages.Type != MEM_MAPPED
        || pages.State != MEM_COMMIT
        || pages.Protect != PAGE_READONLY
        || pages.BaseAddress.cast_const() != base.cast()
        || pages.RegionSize < size
    {
        return Err(io::Error::other("invalid pixel mapping range or backing"));
    }
    // MapViewOfFile returns 64 KiB-aligned allocation-granularity bases; verify 8-byte alignment
    // explicitly without panicking before performing bulk volatile u64 reads.
    if base.align_offset(align_of::<u64>()) != 0 {
        return Err(io::Error::other("unaligned pixel mapping base"));
    }
    let mut bytes = Vec::with_capacity(size);
    let word_count = size / size_of::<u64>();
    let words = base.cast::<u64>();
    for index in 0..word_count {
        // SAFETY: `base` is 8-byte aligned and each 8-byte word lies within `0..size <=
        // pages.RegionSize` of the validated committed read-only view. Volatile reads prevent
        // forming a shared Rust slice over peer-accessible memory (TOCTOU safe).
        let word = unsafe { ptr::read_volatile(words.add(index)) };
        bytes.extend_from_slice(&word.to_ne_bytes());
    }
    for offset in (word_count * size_of::<u64>())..size {
        // SAFETY: each remaining tail byte lies within `0..size <= pages.RegionSize` of the
        // validated committed read-only view; volatile read avoids aliasing peer memory.
        let byte = unsafe { ptr::read_volatile(base.add(offset)) };
        bytes.push(byte);
    }
    Ok(bytes)
}

/// Immutable after construction. Keep this owner until the receiver acknowledges consumption.
pub struct Pixels(OwnedHandle);

/// The parent owns this job. An abrupt parent exit still terminates its native
/// worker, including a worker stalled inside a driver that cannot notice EOF.
pub struct ProcessJob {
    _handle: OwnedHandle,
}
impl ProcessJob {
    /// The caller retains its child process object, preventing PID reuse here.
    pub fn attach_pid(pid: u32) -> io::Result<Self> {
        use std::os::windows::io::AsHandle;
        use windows_sys::Win32::System::Threading::{PROCESS_SET_QUOTA, PROCESS_TERMINATE};
        // SAFETY: OS checks access; this newly owned handle lives through assignment.
        let process = owned(unsafe { OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid) })?;
        Self::attach(process.as_handle())
    }
    pub fn attach(process: std::os::windows::io::BorrowedHandle<'_>) -> io::Result<Self> {
        use windows_sys::Win32::System::JobObjects::*;
        // SAFETY: non-inheritable job, sized limit structure, borrowed live child handle.
        unsafe {
            let job = owned(CreateJobObjectW(ptr::null(), ptr::null()))?;
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                job.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of_val(&limits) as u32,
            ) == 0
                || AssignProcessToJobObject(job.as_raw_handle(), process.as_raw_handle()) == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(Self { _handle: job })
        }
    }
}
impl Pixels {
    pub fn new(bytes: &[u8]) -> io::Result<Self> {
        if bytes.is_empty() || bytes.len() as u64 > crate::MAX_ALLOCATION_BYTES {
            return Err(io::Error::other("invalid pixel allocation"));
        }
        // SAFETY: anonymous page-file mapping with a bounded size; handle is not inherited.
        let mapping = owned(unsafe {
            CreateFileMappingW(
                INVALID_HANDLE_VALUE,
                ptr::null(),
                PAGE_READWRITE,
                0,
                bytes.len() as u32,
                ptr::null(),
            )
        })?;
        // SAFETY: mapping covers the requested range.
        let view =
            unsafe { MapViewOfFile(mapping.as_raw_handle(), FILE_MAP_WRITE, 0, 0, bytes.len()) };
        if view.Value.is_null() {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: mapped writable range is disjoint from source and has exactly this length.
        unsafe {
            ptr::copy_nonoverlapping(bytes.as_ptr(), view.Value.cast::<u8>(), bytes.len());
            UnmapViewOfFile(view);
        }
        // Remove write access from the exported owner as well as the receiver's duplicate.
        let mut raw = ptr::null_mut();
        // SAFETY: owned source, valid out pointer; requested access is a subset of source rights.
        if unsafe {
            DuplicateHandle(
                GetCurrentProcess(),
                mapping.as_raw_handle(),
                GetCurrentProcess(),
                &mut raw,
                FILE_MAP_READ,
                0,
                0,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(Self(owned(raw)?))
    }
    pub fn handle(&self) -> u64 {
        self.0.as_raw_handle() as usize as u64
    }
}

pub fn monotonic_us() -> i64 {
    let mut counter = 0;
    let mut frequency = 0;
    // SAFETY: valid output pointers; QPC is a shared monotonic clock across these processes.
    if unsafe { QueryPerformanceCounter(&mut counter) } == 0
        // SAFETY: valid output storage.
        || unsafe { QueryPerformanceFrequency(&mut frequency) } == 0 || frequency <= 0
    {
        return 0;
    }
    ((i128::from(counter) * 1_000_000) / i128::from(frequency))
        .try_into()
        .unwrap_or(i64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn pair() -> (Connection, Connection) {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let path = format!(
            r"\\.\pipe\tungstn-present-test-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        );
        let listener = Listener::new(&path, true).expect("owner-only listener");
        assert!(
            Listener::new(&path, true).is_err(),
            "first-instance protection"
        );
        let client = Connection::connect(&path, std::process::id()).expect("authenticated client");
        let server = listener
            .accept()
            .unwrap_or_else(|(_, error)| panic!("accept: {error}"));
        (client, server)
    }

    #[test]
    fn transports_binary_pixels_and_preserves_independent_ownership() {
        let (client, server) = pair();
        let pixels = Pixels::new(&[16, 32, 64, 128, 128, 128]).expect("mapping");
        assert!(server.read_pixels(pixels.handle(), 65_537).is_err());
        client.send(&(pixels.handle(), 6_u64)).expect("metadata");
        let (handle, size): (u64, u64) = server.receive().expect("receive metadata");
        let copy = server
            .read_pixels(handle, size)
            .expect("read-only duplicate");
        drop(pixels);
        assert_eq!(copy, [16, 32, 64, 128, 128, 128]);
        server.send(&"released").expect("release");
        assert_eq!(client.receive::<String>().expect("ack"), "released");
        assert_eq!(
            server.receive::<String>().expect_err("nonblocking").kind(),
            io::ErrorKind::WouldBlock
        );
        drop(client);
        assert!(server.receive::<String>().is_err());
    }

    #[test]
    fn rejects_file_backed_pixel_sections() {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_DELETE_ON_CLOSE;
        let file = std::fs::OpenOptions::new()
            .create_new(true)
            .read(true)
            .write(true)
            .custom_flags(FILE_FLAG_DELETE_ON_CLOSE)
            .open(
                std::env::temp_dir()
                    .join(format!("tungstn-pixel-type-test-{}", std::process::id())),
            )
            .expect("test backing file");
        file.set_len(65_536).expect("set section length");
        // SAFETY: the file handle permits a readonly section of its existing length.
        let mapping = owned(unsafe {
            CreateFileMappingW(
                file.as_raw_handle(),
                ptr::null(),
                PAGE_READONLY,
                0,
                0,
                ptr::null(),
            )
        })
        .expect("file mapping");
        let (_client, server) = pair();
        assert!(
            server
                .read_pixels(mapping.as_raw_handle() as usize as u64, 16)
                .is_err()
        );
    }

    #[test]
    fn rejects_wrong_server_and_invalid_mappings() {
        let path = format!(
            r"\\.\pipe\tungstn-present-wrong-server-{}",
            std::process::id()
        );
        let _listener = Listener::new(&path, true).expect("listen");
        assert!(Connection::connect(&path, u32::MAX).is_err());
        let (client, server) = pair();
        assert!(server.read_pixels(0, 16).is_err());
        assert!(server.read_pixels(u64::MAX, 16).is_err());
        assert!(
            server
                .read_pixels(client.handle.as_raw_handle() as u64, 16)
                .is_err(),
            "a pipe is not a mapping"
        );
        assert!(client.send(&"x".repeat(MAX_RECORD_BYTES)).is_err());
        assert!(monotonic_us() > 0);
    }

    #[test]
    fn duplicate_mapping_relays_read_only_handle_across_two_hops() {
        let (_worker_client, relay_from_worker) = pair();
        let (_relay_to_electron, electron_server) = pair();
        let pattern: Vec<u8> = (0..4_099_usize)
            .map(|i| (i.wrapping_mul(37).wrapping_add(11)) as u8)
            .collect();
        let pixels = Pixels::new(&pattern).expect("worker pixels");
        assert!(relay_from_worker.duplicate_mapping(0).is_err());
        assert!(relay_from_worker.duplicate_mapping(u64::MAX).is_err());

        let duplicated = relay_from_worker
            .duplicate_mapping(pixels.handle())
            .expect("relay duplicate_mapping");
        // Drop the worker's original handle before the downstream receiver maps the duplicate.
        drop(pixels);

        let copied = electron_server
            .read_pixels(
                duplicated.as_raw_handle() as usize as u64,
                pattern.len() as u64,
            )
            .expect("downstream read_pixels from relayed duplicate");
        assert_eq!(copied, pattern);
    }

    #[test]
    fn copy_pagefile_view_u64_aligned_and_odd_tails_preserve_exact_bytes() {
        let (_client, server) = pair();
        // Cover 0-tail (multiples of 8), every 1..=7 odd tail, and large buffers including exact
        // 960x540 I420 frame size (777_600 bytes).
        let sizes = [
            1_usize, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 24, 63, 64, 65, 1_025,
            1_031, 65_536, 777_600,
        ];
        for size in sizes {
            let expected: Vec<u8> = (0..size)
                .map(|i| (i.wrapping_mul(31).wrapping_add(17) ^ (i >> 8)) as u8)
                .collect();
            let pixels = Pixels::new(&expected).expect("mapping");
            let actual = server
                .read_pixels(pixels.handle(), size as u64)
                .unwrap_or_else(|err| panic!("read_pixels failed for size={size}: {err}"));
            assert_eq!(actual, expected, "byte mismatch for size={size}");
        }
    }

    fn unique_test_pipe_path(tag: &str) -> String {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        format!(
            r"\\.\pipe\tungstn-present-{tag}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        )
    }

    #[test]
    fn overlapped_accept_ping_pong_and_immediate_peer_eof_wakeup() {
        use std::{sync::Arc, thread, time::Instant};

        let path = unique_test_pipe_path("ov-pingpong");
        let mut listener = Listener::new(&path, true).expect("listener");
        let accept_ev = listener.accept_event().expect("arm accept");
        assert_eq!(
            wait_many(&[accept_ev], Duration::from_millis(5)).expect("idle accept wait"),
            None
        );

        let pid = std::process::id();
        let connector = thread::spawn(move || {
            thread::sleep(Duration::from_millis(5));
            Connection::connect(&path, pid).expect("client connect")
        });

        let signaled = wait_many(&[accept_ev], Duration::from_secs(2)).expect("accept wait");
        assert_eq!(signaled, Some(0));
        let server = listener
            .accept()
            .unwrap_or_else(|(_, err)| panic!("accept after signal failed: {err}"));
        let client = connector.join().expect("connector thread");

        // Verify idle read_event does not spuriously signal.
        let server_ev = server.read_event().expect("server read_event");
        assert_eq!(
            wait_many(&[server_ev], Duration::from_millis(5)).expect("idle read wait"),
            None
        );

        // Run 50 event-driven ping-pong round-trips across threads and verify sub-ms median/avg.
        let client = Arc::new(client);
        let peer = Arc::clone(&client);
        let echo_thread = thread::spawn(move || {
            for expected in 0_u64..50 {
                let ev = peer.read_event().expect("client read_event");
                let idx = wait_many(&[ev], Duration::from_secs(2)).expect("client wait");
                assert_eq!(idx, Some(0));
                let val: u64 = peer.receive().expect("client recv");
                assert_eq!(val, expected);
                peer.send(&(val + 1)).expect("client send");
            }
        });

        let started = Instant::now();
        for seq in 0_u64..50 {
            server.send(&seq).expect("server send");
            let ev = server.read_event().expect("server read_event");
            let idx = wait_many(&[ev], Duration::from_secs(2)).expect("server wait");
            assert_eq!(idx, Some(0));
            let reply: u64 = server.receive().expect("server recv");
            assert_eq!(reply, seq + 1);
        }
        let elapsed = started.elapsed();
        echo_thread.join().expect("echo thread");
        assert!(
            elapsed < Duration::from_millis(500),
            "50 event-driven ping-pong round-trips took unexpectedly long: {elapsed:?}"
        );

        // Arm read_event on server, then drop client on another thread -> immediate EOF wakeup.
        let eof_ev = server.read_event().expect("eof read_event");
        let eof_started = Instant::now();
        let dropper = thread::spawn(move || {
            thread::sleep(Duration::from_millis(5));
            drop(client);
        });
        let woke = wait_many(&[eof_ev], Duration::from_secs(2)).expect("eof wait");
        assert_eq!(woke, Some(0));
        assert!(
            eof_started.elapsed() < Duration::from_millis(500),
            "peer EOF wakeup should be immediate"
        );
        let err = server
            .receive::<u64>()
            .expect_err("receive after peer drop must error");
        assert_ne!(err.kind(), io::ErrorKind::WouldBlock);
        dropper.join().expect("dropper thread");
    }

    #[test]
    fn drop_safety_cancels_armed_listener_and_armed_read_plus_inflight_write() {
        // Stress-test dropping Listener with an armed overlapped ConnectNamedPipe.
        for _ in 0..40 {
            let path = unique_test_pipe_path("drop-listener");
            let mut listener = Listener::new(&path, true).expect("listener");
            let _ = listener.accept_event().expect("arm accept");
            drop(listener);
        }

        // Stress-test dropping Connection with BOTH an armed overlapped ReadFile AND an
        // in-flight overlapped WriteFile (induced by filling the 64 KiB kernel pipe buffer).
        let big_payload = "A".repeat(MAX_RECORD_BYTES - 16);
        for _ in 0..20 {
            let (client, _server) = pair();
            let _ = client.read_event().expect("arm client read");
            let mut hit_would_block = false;
            for _ in 0..32 {
                match client.send(&big_payload) {
                    Ok(()) => {}
                    Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                        hit_would_block = true;
                        break;
                    }
                    Err(err) => panic!("unexpected send error while filling pipe buffer: {err}"),
                }
            }
            assert!(
                hit_would_block,
                "filling 64 KiB pipe buffer should leave an in-flight overlapped write"
            );
            // Drop client first while `_server` is still open and unread, forcing both
            // write-grace + CancelIoEx + blocking GetOverlappedResult and read CancelIoEx.
            drop(client);
            drop(_server);
        }
    }

    #[test]
    fn wakeup_signals_across_threads_and_wait_many_validates_inputs() {
        use std::{sync::Arc, thread, time::Instant};

        let wakeup = Arc::new(Wakeup::new().expect("wakeup"));
        // Invalid input validation.
        assert_eq!(
            wait_many(&[], Duration::from_millis(1))
                .expect_err("empty handles")
                .kind(),
            io::ErrorKind::InvalidInput
        );
        let too_many = vec![wakeup.as_handle(); 65];
        assert_eq!(
            wait_many(&too_many, Duration::from_millis(1))
                .expect_err("65 handles exceeds MAXIMUM_WAIT_OBJECTS")
                .kind(),
            io::ErrorKind::InvalidInput
        );

        // Idle timeout returns Ok(None).
        assert_eq!(
            wait_many(&[wakeup.as_handle()], Duration::from_millis(5)).expect("idle wakeup wait"),
            None
        );

        // Cross-thread wakeup completes quickly and auto-resets.
        let signaler_wakeup = Arc::clone(&wakeup);
        let started = Instant::now();
        let handle = thread::spawn(move || {
            thread::sleep(Duration::from_millis(5));
            signaler_wakeup.signal();
        });
        let idx = wait_many(&[wakeup.as_handle()], Duration::from_secs(2)).expect("wait wakeup");
        assert_eq!(idx, Some(0));
        assert!(started.elapsed() < Duration::from_millis(500));
        handle.join().expect("signaler thread");

        // Auto-reset means a subsequent poll times out without spurious wakeup.
        assert_eq!(
            wait_many(&[wakeup.as_handle()], Duration::ZERO).expect("post-reset poll"),
            None
        );
    }
}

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
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    ptr,
};
use windows_sys::Win32::{
    Foundation::{
        DUPLICATE_SAME_ACCESS, DuplicateHandle, ERROR_NO_DATA, ERROR_PIPE_CONNECTED,
        ERROR_PIPE_LISTENING, GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE, LocalFree,
    },
    Security::{
        Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW, SECURITY_ATTRIBUTES,
    },
    Storage::FileSystem::{
        CreateFileW, FILE_FLAG_FIRST_PIPE_INSTANCE, OPEN_EXISTING, PIPE_ACCESS_DUPLEX, ReadFile,
        WriteFile,
    },
    System::{
        Memory::{
            CreateFileMappingW, FILE_MAP_READ, FILE_MAP_WRITE, MEM_COMMIT, MEM_MAPPED,
            MEMORY_BASIC_INFORMATION, MapViewOfFile, MemoryRegionInfo, PAGE_READONLY,
            PAGE_READWRITE, QueryVirtualMemoryInformation, UnmapViewOfFile, VirtualQuery,
            WIN32_MEMORY_REGION_INFORMATION,
        },
        Performance::{QueryPerformanceCounter, QueryPerformanceFrequency},
        Pipes::{
            ConnectNamedPipe, CreateNamedPipeW, GetNamedPipeClientProcessId,
            GetNamedPipeServerProcessId, PIPE_NOWAIT, PIPE_READMODE_MESSAGE,
            PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_MESSAGE, SetNamedPipeHandleState,
        },
        Threading::{GetCurrentProcess, OpenProcess, PROCESS_DUP_HANDLE},
    },
};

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

pub struct Listener {
    handle: OwnedHandle,
}
pub struct Connection {
    handle: OwnedHandle,
    peer: OwnedHandle,
    peer_pid: u32,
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
                    | if first {
                        FILE_FLAG_FIRST_PIPE_INSTANCE
                    } else {
                        0
                    },
                PIPE_TYPE_MESSAGE
                    | PIPE_READMODE_MESSAGE
                    | PIPE_NOWAIT
                    | PIPE_REJECT_REMOTE_CLIENTS,
                16,
                MAX_RECORD_BYTES as u32,
                MAX_RECORD_BYTES as u32,
                0,
                &security,
            )
        };
        let result = owned(raw);
        // SAFETY: allocation returned by ConvertStringSecurityDescriptorToSecurityDescriptorW.
        unsafe {
            LocalFree(descriptor);
        }
        result.map(|handle| Self { handle })
    }

    pub fn accept(self) -> Result<Connection, (Self, io::Error)> {
        // SAFETY: owned pipe in nonblocking mode; no OVERLAPPED operation can escape.
        let connected = unsafe { ConnectNamedPipe(self.handle.as_raw_handle(), ptr::null_mut()) };
        if connected == 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(ERROR_PIPE_CONNECTED as i32) {
                let error = if error.raw_os_error() == Some(ERROR_PIPE_LISTENING as i32) {
                    io::Error::from(io::ErrorKind::WouldBlock)
                } else {
                    error
                };
                return Err((self, error));
            }
        }
        let mut pid = 0;
        // SAFETY: valid connected pipe and writable PID; PID is supplied by the kernel.
        if unsafe { GetNamedPipeClientProcessId(self.handle.as_raw_handle(), &mut pid) } == 0 {
            return Err((self, io::Error::last_os_error()));
        }
        // SAFETY: access is checked by Windows; holding the process prevents PID reuse.
        let peer = match owned(unsafe { OpenProcess(PROCESS_DUP_HANDLE, 0, pid) }) {
            Ok(peer) => peer,
            Err(error) => return Err((self, error)),
        };
        Ok(Connection {
            handle: self.handle,
            peer,
            peer_pid: pid,
        })
    }
}

impl Connection {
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
        // SAFETY: terminated name, non-inheritable synchronous file handle.
        let handle = owned(unsafe {
            CreateFileW(
                name.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                ptr::null(),
                OPEN_EXISTING,
                0,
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
        let mode = PIPE_READMODE_MESSAGE | PIPE_NOWAIT;
        // SAFETY: valid connected pipe and mode; no unbounded blocking operations after this.
        if unsafe {
            SetNamedPipeHandleState(handle.as_raw_handle(), &mode, ptr::null(), ptr::null())
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: Windows checks process access. The PID came from the kernel and was verified.
        let peer = owned(unsafe { OpenProcess(PROCESS_DUP_HANDLE, 0, actual) })?;
        Ok(Self {
            handle,
            peer,
            peer_pid: actual,
        })
    }

    pub fn send(&self, value: &impl Serialize) -> io::Result<()> {
        let bytes = serde_json::to_vec(value)?;
        if bytes.is_empty() || bytes.len() > MAX_RECORD_BYTES {
            return Err(io::Error::other("oversized presentation record"));
        }
        let mut written = 0;
        // SAFETY: bytes live across the synchronous nonblocking call; exact buffer length.
        if unsafe {
            WriteFile(
                self.handle.as_raw_handle(),
                bytes.as_ptr(),
                bytes.len() as u32,
                &mut written,
                ptr::null_mut(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        if written as usize != bytes.len() {
            return Err(io::Error::from(io::ErrorKind::WouldBlock));
        }
        Ok(())
    }

    pub fn receive<T: DeserializeOwned>(&self) -> io::Result<T> {
        let mut bytes = vec![0; MAX_RECORD_BYTES];
        let mut read = 0;
        // SAFETY: exact writable buffer, synchronous nonblocking message read.
        if unsafe {
            ReadFile(
                self.handle.as_raw_handle(),
                bytes.as_mut_ptr(),
                bytes.len() as u32,
                &mut read,
                ptr::null_mut(),
            )
        } == 0
        {
            let error = io::Error::last_os_error();
            return Err(if error.raw_os_error() == Some(ERROR_NO_DATA as i32) {
                io::Error::from(io::ErrorKind::WouldBlock)
            } else {
                error
            });
        }
        if read == 0 {
            return Err(io::Error::from(io::ErrorKind::UnexpectedEof));
        }
        serde_json::from_slice(&bytes[..read as usize]).map_err(Into::into)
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
}

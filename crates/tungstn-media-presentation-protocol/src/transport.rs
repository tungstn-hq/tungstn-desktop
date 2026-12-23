//! Bounded Linux SOCK_SEQPACKET records and immutable CPU frame capabilities.
//!
//! rustix owns ancillary descriptors even on truncated/failed receives. No raw descriptor
//! numbers cross a serialization boundary, and no unsafe mapping of peer memory is needed.

use std::{
    fs::File,
    io::{self, IoSlice, IoSliceMut, Write},
    mem::MaybeUninit,
    os::fd::{AsFd, BorrowedFd, OwnedFd},
    os::unix::fs::FileExt,
    path::Path,
};

use rustix::{
    fs::{MemfdFlags, SealFlags, fcntl_add_seals, fcntl_get_seals, memfd_create},
    net::{
        self, AddressFamily, RecvAncillaryBuffer, RecvAncillaryMessage, RecvFlags, ReturnFlags,
        SendAncillaryBuffer, SendAncillaryMessage, SendFlags, SocketAddrUnix, SocketFlags,
        SocketType,
    },
};
use serde::{Serialize, de::DeserializeOwned};

use crate::linux::{MAX_ALLOCATION_BYTES, MAX_OBJECTS, MAX_RECORD_BYTES};

fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.into())
}

pub fn socket() -> io::Result<OwnedFd> {
    Ok(net::socket_with(
        AddressFamily::UNIX,
        SocketType::SEQPACKET,
        SocketFlags::CLOEXEC | SocketFlags::NONBLOCK,
        None,
    )?)
}

pub fn listen(path: &Path) -> io::Result<OwnedFd> {
    let fd = socket()?;
    net::bind(&fd, &SocketAddrUnix::new(path)?)?;
    net::listen(&fd, 12)?;
    Ok(fd)
}

pub fn connect(path: &Path) -> io::Result<OwnedFd> {
    let fd = socket()?;
    net::connect(&fd, &SocketAddrUnix::new(path)?)?;
    verify_peer(&fd)?;
    Ok(fd)
}

pub fn accept(listener: &OwnedFd) -> io::Result<OwnedFd> {
    let fd = net::accept_with(listener, SocketFlags::CLOEXEC | SocketFlags::NONBLOCK)?;
    verify_peer(&fd)?;
    Ok(fd)
}

/// Authenticate the child before sending any decoder request, including its nonce.
pub fn accept_child(listener: &OwnedFd, child_pid: u32) -> io::Result<OwnedFd> {
    let fd = net::accept_with(listener, SocketFlags::CLOEXEC | SocketFlags::NONBLOCK)?;
    let peer = net::sockopt::socket_peercred(&fd)?;
    if peer.uid != rustix::process::geteuid() || peer.pid.as_raw_pid().cast_unsigned() != child_pid
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "decoder peer identity mismatch",
        ));
    }
    Ok(fd)
}

pub fn verify_peer(fd: &OwnedFd) -> io::Result<()> {
    let peer = net::sockopt::socket_peercred(fd)?;
    if peer.uid != rustix::process::geteuid() {
        return Err(invalid("presentation peer UID mismatch"));
    }
    Ok(())
}

pub fn send<T: Serialize>(socket: &OwnedFd, value: &T, fds: &[BorrowedFd<'_>]) -> io::Result<()> {
    let data = serde_json::to_vec(value).map_err(|error| invalid(error.to_string()))?;
    send_record(socket, &data, fds)
}

pub fn send_record(socket: &OwnedFd, data: &[u8], fds: &[BorrowedFd<'_>]) -> io::Result<()> {
    if data.is_empty() || data.len() > MAX_RECORD_BYTES || fds.len() > MAX_OBJECTS {
        return Err(invalid("presentation record limit exceeded"));
    }
    let mut storage = [MaybeUninit::uninit(); rustix::cmsg_space!(ScmRights(MAX_OBJECTS))];
    let mut ancillary = SendAncillaryBuffer::new(&mut storage);
    if !fds.is_empty() && !ancillary.push(SendAncillaryMessage::ScmRights(fds)) {
        return Err(invalid("ancillary descriptor limit exceeded"));
    }
    let written = net::sendmsg(
        socket,
        &[IoSlice::new(data)],
        &mut ancillary,
        SendFlags::DONTWAIT | SendFlags::NOSIGNAL,
    )?;
    if written != data.len() {
        return Err(invalid("partial presentation record"));
    }
    Ok(())
}

pub fn receive<T: DeserializeOwned>(socket: &OwnedFd) -> io::Result<(T, Vec<OwnedFd>)> {
    let mut bytes = vec![0; MAX_RECORD_BYTES];
    let mut storage = [MaybeUninit::uninit(); rustix::cmsg_space!(ScmRights(MAX_OBJECTS))];
    let mut ancillary = RecvAncillaryBuffer::new(&mut storage);
    let message = net::recvmsg(
        socket,
        &mut [IoSliceMut::new(&mut bytes)],
        &mut ancillary,
        RecvFlags::DONTWAIT | RecvFlags::CMSG_CLOEXEC,
    )?;
    // The ancillary buffer's destructor closes all rights that have not been drained,
    // including rights attached to a truncated or malformed record.
    if message
        .flags
        .intersects(ReturnFlags::TRUNC | ReturnFlags::CTRUNC)
    {
        return Err(invalid("truncated presentation record or ancillary data"));
    }
    if message.bytes == 0 {
        return Err(io::Error::from(io::ErrorKind::UnexpectedEof));
    }
    let mut fds = Vec::new();
    for control in ancillary.drain() {
        match control {
            RecvAncillaryMessage::ScmRights(rights) => fds.extend(rights),
            _ => return Err(invalid("unexpected presentation ancillary data")),
        }
    }
    let value = serde_json::from_slice(&bytes[..message.bytes])
        .map_err(|error| invalid(error.to_string()))?;
    Ok((value, fds))
}

pub fn sealed_pixels(bytes: &[u8]) -> io::Result<File> {
    if bytes.is_empty() || bytes.len() as u64 > MAX_ALLOCATION_BYTES {
        return Err(invalid("CPU frame budget exceeded"));
    }
    let mut file = File::from(memfd_create(
        c"tungstn-video",
        MemfdFlags::CLOEXEC | MemfdFlags::ALLOW_SEALING,
    )?);
    file.write_all(bytes)?;
    fcntl_add_seals(&file, required_seals() | SealFlags::SEAL)?;
    Ok(file)
}

fn required_seals() -> SealFlags {
    SealFlags::GROW | SealFlags::SHRINK | SealFlags::WRITE
}

pub fn read_pixels(fd: OwnedFd, size: u64) -> io::Result<Vec<u8>> {
    if size == 0 || size > MAX_ALLOCATION_BYTES || !fcntl_get_seals(&fd)?.contains(required_seals())
    {
        return Err(invalid("CPU frame must be an immutable sealed allocation"));
    }
    let file = File::from(fd);
    if file.metadata()?.len() != size {
        return Err(invalid("CPU allocation size mismatch"));
    }
    let mut data = vec![0; usize::try_from(size).map_err(|_| invalid("CPU frame size overflow"))?];
    // SCM_RIGHTS/dup share an open-file description. Positional reads avoid racing another
    // consumer's offset when SDK compatibility conversion and presentation run concurrently.
    file.read_exact_at(&mut data, 0)?;
    Ok(data)
}

pub fn monotonic_us() -> i64 {
    let now = rustix::time::clock_gettime(rustix::time::ClockId::Monotonic);
    now.tv_sec
        .saturating_mul(1_000_000)
        .saturating_add(now.tv_nsec / 1_000)
}

/// Nonblocking Linux wakeup signal suitable for multiplexing with `wait_readable_many`.
pub struct Wakeup {
    fd: OwnedFd,
}

impl Wakeup {
    pub fn new() -> io::Result<Self> {
        let fd = rustix::event::eventfd(
            0,
            rustix::event::EventfdFlags::CLOEXEC | rustix::event::EventfdFlags::NONBLOCK,
        )?;
        Ok(Self { fd })
    }

    pub fn signal(&self) {
        let bytes = 1_u64.to_ne_bytes();
        while let Err(error) = rustix::io::write(&self.fd, &bytes) {
            if error != rustix::io::Errno::INTR {
                break;
            }
        }
    }

    pub fn drain(&self) {
        let mut bytes = [0_u8; 8];
        loop {
            match rustix::io::read(&self.fd, &mut bytes) {
                Ok(0) => break,
                Ok(_) => {}
                Err(rustix::io::Errno::INTR) => {}
                Err(_) => break,
            }
        }
    }

    pub fn as_fd(&self) -> BorrowedFd<'_> {
        self.fd.as_fd()
    }
}

impl AsFd for Wakeup {
    fn as_fd(&self) -> BorrowedFd<'_> {
        self.fd.as_fd()
    }
}

pub fn wait_readable(fd: &OwnedFd, milliseconds: i64) -> io::Result<()> {
    wait_readable_many(&[fd.as_fd()], milliseconds)
}

pub fn wait_readable_many(fds: &[BorrowedFd<'_>], milliseconds: i64) -> io::Result<()> {
    let clamped = milliseconds.max(0);
    let timeout = rustix::time::Timespec {
        tv_sec: clamped / 1000,
        tv_nsec: (clamped % 1000) * 1_000_000,
    };
    let mut poll_fds: Vec<rustix::event::PollFd<'_>> = fds
        .iter()
        .map(|&fd| rustix::event::PollFd::from_borrowed_fd(fd, rustix::event::PollFlags::IN))
        .collect();
    match rustix::event::poll(&mut poll_fds, Some(&timeout)) {
        Ok(_) | Err(rustix::io::Errno::INTR) => Ok(()),
        Err(error) => Err(error.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::fd::AsFd;

    #[test]
    fn decoder_accepts_only_the_expected_peer_pid() {
        let pid = std::process::id();
        let name = format!("tungstn-test-accept-child-{pid}");
        let address = SocketAddrUnix::new_abstract_name(name.as_bytes()).expect("address");
        let listener = socket().expect("listener");
        net::bind(&listener, &address).expect("bind");
        net::listen(&listener, 2).expect("listen");

        let client = socket().expect("client");
        net::connect(&client, &address).expect("connect");
        let error = accept_child(&listener, 0).expect_err("mismatched PID");
        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
        let client = socket().expect("client");
        net::connect(&client, &address).expect("connect");
        accept_child(&listener, pid).expect("matching PID");
    }

    #[test]
    fn transfers_immutable_pixels_and_cloexec_ownership() {
        let (a, b) = net::socketpair(
            AddressFamily::UNIX,
            SocketType::SEQPACKET,
            SocketFlags::CLOEXEC,
            None,
        )
        .expect("sockets");
        verify_peer(&a).expect("same user");
        let pixels = sealed_pixels(&[1, 2, 3, 4]).expect("sealed memfd");
        send(&a, &4_u64, &[pixels.as_fd()]).expect("send");
        let (size, mut fds) = receive::<u64>(&b).expect("receive");
        assert_eq!(fds.len(), 1);
        assert!(
            rustix::io::fcntl_getfd(&fds[0])
                .expect("flags")
                .contains(rustix::io::FdFlags::CLOEXEC)
        );
        drop(pixels);
        assert_eq!(
            read_pixels(fds.remove(0), size).expect("pixels"),
            [1, 2, 3, 4]
        );
    }

    #[test]
    fn wakeup_wakes_wait_readable_many_and_drains_cleanly() {
        let wakeup = std::sync::Arc::new(Wakeup::new().expect("wakeup"));
        wakeup.signal();
        let started = std::time::Instant::now();
        wait_readable_many(&[wakeup.as_fd()], 500).expect("immediate wakeup");
        assert!(started.elapsed() < std::time::Duration::from_millis(50));

        wakeup.drain();
        let started = std::time::Instant::now();
        wait_readable_many(&[wakeup.as_fd()], 15).expect("drained wakeup waits for timeout");
        assert!(started.elapsed() >= std::time::Duration::from_millis(10));

        let (a, b) = net::socketpair(
            AddressFamily::UNIX,
            SocketType::SEQPACKET,
            SocketFlags::CLOEXEC | SocketFlags::NONBLOCK,
            None,
        )
        .expect("sockets");

        let signaller = std::sync::Arc::clone(&wakeup);
        let (tx, rx) = std::sync::mpsc::channel();
        let handle = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(15));
            let sent = std::time::Instant::now();
            signaller.signal();
            let _ = tx.send(sent);
        });
        wait_readable_many(&[wakeup.as_fd(), b.as_fd()], 500).expect("wakeup from thread");
        let wake_latency = rx.recv().expect("signal time").elapsed();
        handle.join().expect("signaller thread");
        assert!(
            wake_latency < std::time::Duration::from_millis(50),
            "eventfd wakeup took {wake_latency:?}"
        );
        wakeup.drain();

        let (tx, rx) = std::sync::mpsc::channel();
        let handle = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(15));
            let sent = std::time::Instant::now();
            send(&a, &7_u64, &[]).expect("socket send");
            let _ = tx.send(sent);
        });
        wait_readable_many(&[wakeup.as_fd(), b.as_fd()], 500).expect("socket wakeup");
        let wake_latency = rx.recv().expect("send time").elapsed();
        handle.join().expect("sender thread");
        assert!(
            wake_latency < std::time::Duration::from_millis(50),
            "socket wakeup took {wake_latency:?}"
        );
        assert_eq!(receive::<u64>(&b).expect("socket receive").0, 7);
    }

    #[test]
    fn rejects_mutable_memory_and_malformed_records() {
        let fd = memfd_create(c"unsealed", MemfdFlags::CLOEXEC).expect("memfd");
        assert!(read_pixels(fd, 4).is_err());
        let (a, b) = net::socketpair(
            AddressFamily::UNIX,
            SocketType::SEQPACKET,
            SocketFlags::CLOEXEC,
            None,
        )
        .expect("sockets");
        let pixels = sealed_pixels(&[1]).expect("memfd");
        send_record(&a, b"invalid-json", &[pixels.as_fd()]).expect("send");
        assert!(receive::<u64>(&b).is_err());
        send(&a, &2_u64, &[]).expect("next record");
        assert_eq!(
            receive::<u64>(&b).expect("record boundaries preserved").0,
            2
        );
    }
}

#[cfg(test)]
mod boundary_tests {
    use super::*;
    use std::os::fd::AsFd;

    #[test]
    fn rejects_truncated_rights_and_oversized_records_without_poisoning_channel() {
        let (a, b) = net::socketpair(
            AddressFamily::UNIX,
            SocketType::SEQPACKET,
            SocketFlags::CLOEXEC,
            None,
        )
        .expect("sockets");
        let pixels = sealed_pixels(&[7]).expect("pixels");
        let rights = [pixels.as_fd(); 8];
        let mut storage = [MaybeUninit::uninit(); rustix::cmsg_space!(ScmRights(8))];
        let mut ancillary = SendAncillaryBuffer::new(&mut storage);
        assert!(ancillary.push(SendAncillaryMessage::ScmRights(&rights)));
        net::sendmsg(
            &a,
            &[IoSlice::new(b"1")],
            &mut ancillary,
            SendFlags::NOSIGNAL,
        )
        .expect("send oversized rights");
        assert!(receive::<u64>(&b).is_err());
        let bytes = vec![b' '; MAX_RECORD_BYTES + 1];
        net::send(&a, &bytes, SendFlags::NOSIGNAL).expect("oversized message");
        assert!(receive::<u64>(&b).is_err());
        send(&a, &42_u64, &[pixels.as_fd()]).expect("valid message");
        let (value, rights) = receive::<u64>(&b).expect("channel still usable");
        assert_eq!(value, 42);
        assert_eq!(rights.len(), 1);
    }

    #[test]
    fn shared_file_offsets_do_not_corrupt_concurrent_cpu_consumers() {
        let expected = vec![71; 65_537];
        let file = sealed_pixels(&expected).expect("pixels");
        let copy = file.try_clone().expect("duplicate");
        let thread = std::thread::spawn(move || {
            for _ in 0..100 {
                assert_eq!(
                    read_pixels(copy.try_clone().expect("dup").into(), 65_537).expect("pixels"),
                    vec![71; 65_537]
                );
            }
        });
        for _ in 0..100 {
            assert_eq!(
                read_pixels(file.try_clone().expect("dup").into(), 65_537).expect("pixels"),
                expected
            );
        }
        thread.join().expect("reader");
    }
}

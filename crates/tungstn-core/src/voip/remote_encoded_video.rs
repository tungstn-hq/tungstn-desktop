//! Authenticated transport for encoded local-preview access units.

use std::{env, io::IoSlice, net::SocketAddr};

use tokio::{
    io::{AsyncWrite, AsyncWriteExt},
    net::TcpStream,
};

const AUTH_MAGIC: &[u8; 8] = b"TGVIPC01";
const BRIDGE_ADDRESS_ENV: &str = "TUNGSTN_ENCODED_VIDEO_BRIDGE_ADDRESS";
const FRAME_VERSION: u8 = 1;
pub(super) const FLAG_KEY_FRAME: u8 = 1;
const FLAG_TRACK_ENDED: u8 = 2;
pub(super) const FLAG_LOCAL_PREVIEW: u8 = 4;
const MAX_ENCODED_FRAME_BYTES: usize = 32 * 1024 * 1024;
const MAX_MIME_TYPE_BYTES: usize = 256;
const MAX_TRACK_SID_BYTES: usize = 1024;
#[derive(Clone)]
pub(super) struct EncodedVideoBridgeEndpoint {
    address: SocketAddr,
    nonce: [u8; 32],
}

fn parse_loopback_bridge_address(raw: &str) -> Option<SocketAddr> {
    let address: SocketAddr = raw.parse().ok()?;
    if !address.ip().is_loopback() || address.port() == 0 {
        tracing::warn!("ignoring non-loopback encoded video bridge address");
        return None;
    }
    Some(address)
}

impl EncodedVideoBridgeEndpoint {
    pub(super) fn from_environment() -> Option<Self> {
        let raw = env::var(BRIDGE_ADDRESS_ENV).ok()?;
        let address = parse_loopback_bridge_address(&raw)?;
        let nonce = crate::desktop_bootstrap::encoded_video_nonce()?;
        Some(Self { address, nonce })
    }

    pub(super) async fn connect(&self) -> std::io::Result<TcpStream> {
        if !self.address.ip().is_loopback() || self.address.port() == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "encoded video bridge address must be a loopback endpoint",
            ));
        }
        #[expect(
            clippy::disallowed_methods,
            reason = "Authenticated loopback-only (127.0.0.1 / ::1) encoded-video IPC bridge to parent Electron process; address is verified loopback above"
        )]
        let mut stream = TcpStream::connect(self.address).await?;
        stream.set_nodelay(true)?;
        stream.write_all(AUTH_MAGIC).await?;
        stream.write_all(&self.nonce).await?;
        Ok(stream)
    }
}

pub(super) async fn write_track_ended(
    stream: &mut TcpStream,
    track_sid: &str,
    additional_flags: u8,
) -> std::io::Result<()> {
    write_message(
        stream,
        EncodedVideoMessage {
            track_sid,
            mime_type: "",
            timestamp: 0,
            ssrc: 0,
            flags: FLAG_TRACK_ENDED | additional_flags,
            data: &[],
        },
    )
    .await
}

pub(super) struct EncodedVideoMessage<'a> {
    pub track_sid: &'a str,
    pub mime_type: &'a str,
    pub timestamp: u32,
    pub ssrc: u32,
    pub flags: u8,
    pub data: &'a [u8],
}

pub(super) async fn write_message(
    stream: &mut TcpStream,
    message: EncodedVideoMessage<'_>,
) -> std::io::Result<()> {
    write_message_to(stream, message).await
}

async fn write_message_to<W: AsyncWrite + Unpin>(
    stream: &mut W,
    message: EncodedVideoMessage<'_>,
) -> std::io::Result<()> {
    if message.data.len() > MAX_ENCODED_FRAME_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "encoded video frame exceeds bridge limit",
        ));
    }
    if message.mime_type.len() > MAX_MIME_TYPE_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "video MIME type is too long",
        ));
    }
    if message.track_sid.len() > MAX_TRACK_SID_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "video track ID is too long",
        ));
    }
    let mime_len = u16::try_from(message.mime_type.len()).map_err(|_| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "video MIME type is too long",
        )
    })?;
    let track_len = u16::try_from(message.track_sid.len()).map_err(|_| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "video track ID is too long",
        )
    })?;
    let data_len = u32::try_from(message.data.len()).map_err(|_| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "encoded video frame is too large",
        )
    })?;
    let body_len = 20_u32
        .checked_add(u32::from(mime_len))
        .and_then(|len| len.checked_add(u32::from(track_len)))
        .and_then(|len| len.checked_add(data_len))
        .ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "video message is too large",
            )
        })?;

    let mime_bytes = message.mime_type.as_bytes();
    let track_bytes = message.track_sid.as_bytes();
    let mut header = Vec::with_capacity(24 + mime_bytes.len() + track_bytes.len());
    header.extend_from_slice(&body_len.to_le_bytes());
    header.push(FRAME_VERSION);
    header.push(message.flags);
    header.extend_from_slice(&mime_len.to_le_bytes());
    header.extend_from_slice(&track_len.to_le_bytes());
    header.extend_from_slice(&0_u16.to_le_bytes());
    header.extend_from_slice(&message.timestamp.to_le_bytes());
    header.extend_from_slice(&message.ssrc.to_le_bytes());
    header.extend_from_slice(&data_len.to_le_bytes());
    header.extend_from_slice(mime_bytes);
    header.extend_from_slice(track_bytes);

    write_all_vectored(stream, &header, message.data).await
}

async fn write_all_vectored<W: AsyncWrite + Unpin>(
    stream: &mut W,
    mut head: &[u8],
    mut tail: &[u8],
) -> std::io::Result<()> {
    while !head.is_empty() || !tail.is_empty() {
        let written = if head.is_empty() {
            stream.write(tail).await?
        } else if tail.is_empty() {
            stream.write(head).await?
        } else {
            let slices = [IoSlice::new(head), IoSlice::new(tail)];
            stream.write_vectored(&slices).await?
        };
        if written == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::WriteZero,
                "failed to write whole vectored encoded video message",
            ));
        }
        if written < head.len() {
            head = &head[written..];
        } else {
            let tail_advance = written - head.len();
            head = &[];
            tail = tail.get(tail_advance..).ok_or_else(|| {
                std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "vectored write reported more bytes than provided",
                )
            })?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::{
        io::{self, IoSlice},
        net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
        pin::Pin,
        task::{Context, Poll},
    };

    use tokio::io::AsyncWrite;

    use super::{
        EncodedVideoBridgeEndpoint, EncodedVideoMessage, FLAG_KEY_FRAME, FLAG_LOCAL_PREVIEW,
        FLAG_TRACK_ENDED, parse_loopback_bridge_address, write_all_vectored, write_message_to,
    };

    struct PartialVectoredWriter {
        written: Vec<u8>,
        max_per_write: usize,
        vectored_calls: usize,
        fail_with_zero: bool,
    }

    impl AsyncWrite for PartialVectoredWriter {
        fn poll_write(
            mut self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
            buf: &[u8],
        ) -> Poll<io::Result<usize>> {
            if self.fail_with_zero {
                return Poll::Ready(Ok(0));
            }
            let n = buf.len().min(self.max_per_write);
            self.written.extend_from_slice(&buf[..n]);
            Poll::Ready(Ok(n))
        }

        fn poll_write_vectored(
            mut self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
            bufs: &[IoSlice<'_>],
        ) -> Poll<io::Result<usize>> {
            self.vectored_calls += 1;
            if self.fail_with_zero {
                return Poll::Ready(Ok(0));
            }
            let mut remaining = self.max_per_write;
            let mut total = 0;
            for slice in bufs {
                if remaining == 0 {
                    break;
                }
                let take = slice.len().min(remaining);
                self.written.extend_from_slice(&slice[..take]);
                total += take;
                remaining -= take;
            }
            Poll::Ready(Ok(total))
        }

        fn is_write_vectored(&self) -> bool {
            true
        }

        fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
            Poll::Ready(Ok(()))
        }

        fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }

    struct OverreportingWriter;

    impl AsyncWrite for OverreportingWriter {
        fn poll_write(
            self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
            buf: &[u8],
        ) -> Poll<io::Result<usize>> {
            Poll::Ready(Ok(buf.len() + 1))
        }

        fn poll_write_vectored(
            self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
            bufs: &[IoSlice<'_>],
        ) -> Poll<io::Result<usize>> {
            let total: usize = bufs.iter().map(|slice| slice.len()).sum();
            Poll::Ready(Ok(total + 5))
        }

        fn is_write_vectored(&self) -> bool {
            true
        }

        fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
            Poll::Ready(Ok(()))
        }

        fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }

    #[tokio::test]
    async fn write_all_vectored_handles_single_shot_partial_splits_and_write_zero() {
        let head = b"HEADER-BYTES-1234";
        let tail = b"PAYLOAD-DATA-567890";
        let expected: Vec<u8> = head.iter().chain(tail.iter()).copied().collect();

        // Single-shot vectored write sends header + payload in 1 syscall.
        let mut single = PartialVectoredWriter {
            written: Vec::new(),
            max_per_write: 1024,
            vectored_calls: 0,
            fail_with_zero: false,
        };
        write_all_vectored(&mut single, head, tail)
            .await
            .expect("single shot");
        assert_eq!(single.written, expected);
        assert_eq!(single.vectored_calls, 1);

        // Partial writes across every boundary size reassemble identically.
        for chunk in [1_usize, 3, 7, head.len() - 1, head.len(), head.len() + 2] {
            let mut writer = PartialVectoredWriter {
                written: Vec::new(),
                max_per_write: chunk,
                vectored_calls: 0,
                fail_with_zero: false,
            };
            write_all_vectored(&mut writer, head, tail)
                .await
                .expect("partial write");
            assert_eq!(writer.written, expected, "mismatch for chunk size {chunk}");
        }

        // WriteZero surfaces cleanly without looping.
        let mut zero = PartialVectoredWriter {
            written: Vec::new(),
            max_per_write: 16,
            vectored_calls: 0,
            fail_with_zero: true,
        };
        let err = write_all_vectored(&mut zero, head, tail)
            .await
            .expect_err("zero write must fail");
        assert_eq!(err.kind(), io::ErrorKind::WriteZero);

        // Over-reporting AsyncWrite fails with InvalidData instead of panicking on slice bounds.
        let mut over = OverreportingWriter;
        let err = write_all_vectored(&mut over, head, tail)
            .await
            .expect_err("over-reporting write must fail");
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    }

    #[tokio::test]
    async fn write_message_serializes_exact_wire_frame_in_single_vectored_write() {
        let payload = [0x00_u8, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x34];
        let mut writer = PartialVectoredWriter {
            written: Vec::new(),
            max_per_write: 4096,
            vectored_calls: 0,
            fail_with_zero: false,
        };
        write_message_to(
            &mut writer,
            EncodedVideoMessage {
                track_sid: "screen_share",
                mime_type: "video/H264",
                timestamp: 90_000,
                ssrc: 7,
                flags: FLAG_KEY_FRAME | FLAG_LOCAL_PREVIEW,
                data: &payload,
            },
        )
        .await
        .expect("write_message_to");

        assert_eq!(writer.vectored_calls, 1);
        let raw = &writer.written;
        let mime = b"video/H264";
        let track = b"screen_share";
        let body_len = (20 + mime.len() + track.len() + payload.len()) as u32;
        assert_eq!(raw.len(), 4 + body_len as usize);
        assert_eq!(&raw[0..4], &body_len.to_le_bytes());
        assert_eq!(raw[4], 1);
        assert_eq!(raw[5], FLAG_KEY_FRAME | FLAG_LOCAL_PREVIEW);
        assert_eq!(&raw[6..8], &(mime.len() as u16).to_le_bytes());
        assert_eq!(&raw[8..10], &(track.len() as u16).to_le_bytes());
        assert_eq!(&raw[10..12], &0_u16.to_le_bytes());
        assert_eq!(&raw[12..16], &90_000_u32.to_le_bytes());
        assert_eq!(&raw[16..20], &7_u32.to_le_bytes());
        assert_eq!(&raw[20..24], &(payload.len() as u32).to_le_bytes());
        assert_eq!(&raw[24..24 + mime.len()], mime);
        assert_eq!(&raw[24 + mime.len()..24 + mime.len() + track.len()], track);
        assert_eq!(&raw[24 + mime.len() + track.len()..], &payload);

        // Empty-payload track-ended frame also serializes cleanly.
        let mut ended_writer = PartialVectoredWriter {
            written: Vec::new(),
            max_per_write: 4096,
            vectored_calls: 0,
            fail_with_zero: false,
        };
        write_message_to(
            &mut ended_writer,
            EncodedVideoMessage {
                track_sid: "screen_share",
                mime_type: "",
                timestamp: 0,
                ssrc: 0,
                flags: FLAG_TRACK_ENDED | FLAG_LOCAL_PREVIEW,
                data: &[],
            },
        )
        .await
        .expect("write track ended");
        assert_eq!(ended_writer.written.len(), 24 + track.len());
    }

    #[test]
    fn parse_loopback_bridge_address_accepts_loopback_and_rejects_non_loopback_or_zero_port() {
        assert_eq!(
            parse_loopback_bridge_address("127.0.0.1:41234"),
            Some(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 41234))
        );
        assert_eq!(
            parse_loopback_bridge_address("[::1]:41234"),
            Some(SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), 41234))
        );

        for rejected in [
            "192.0.2.1:9999",
            "0.0.0.0:9999",
            "[::]:9999",
            "10.0.0.1:8080",
            "127.0.0.1:0",
            "[::1]:0",
            "localhost:41234",
            "not-a-socket-addr",
            "",
        ] {
            assert_eq!(
                parse_loopback_bridge_address(rejected),
                None,
                "bridge address {rejected:?} must be rejected"
            );
        }
    }

    #[tokio::test]
    async fn connect_refuses_non_loopback_endpoint_as_defense_in_depth() {
        let endpoint = EncodedVideoBridgeEndpoint {
            address: "192.0.2.1:9999".parse().expect("valid test addr"),
            nonce: [0x5A; 32],
        };
        let err = endpoint
            .connect()
            .await
            .expect_err("non-loopback connect must fail closed");
        assert_eq!(err.kind(), std::io::ErrorKind::PermissionDenied);
    }
}

//! Authenticated transport for encoded local-preview access units.

use std::{env, net::SocketAddr};

use tokio::{io::AsyncWriteExt, net::TcpStream};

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

    let mut header = [0_u8; 24];
    header[0..4].copy_from_slice(&body_len.to_le_bytes());
    header[4] = FRAME_VERSION;
    header[5] = message.flags;
    header[6..8].copy_from_slice(&mime_len.to_le_bytes());
    header[8..10].copy_from_slice(&track_len.to_le_bytes());
    header[12..16].copy_from_slice(&message.timestamp.to_le_bytes());
    header[16..20].copy_from_slice(&message.ssrc.to_le_bytes());
    header[20..24].copy_from_slice(&data_len.to_le_bytes());

    stream.write_all(&header).await?;
    stream.write_all(message.mime_type.as_bytes()).await?;
    stream.write_all(message.track_sid.as_bytes()).await?;
    stream.write_all(message.data).await
}

#[cfg(test)]
mod tests {
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

    use super::{EncodedVideoBridgeEndpoint, parse_loopback_bridge_address};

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

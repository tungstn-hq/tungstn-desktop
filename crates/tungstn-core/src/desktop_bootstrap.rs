//! Secrets installed by the desktop host before starting any core services.

use std::sync::OnceLock;
use tokio::io::{AsyncRead, AsyncReadExt};
use zeroize::Zeroizing;

struct VideoNonces {
    presentation: [u8; 16],
    encoded: [u8; 32],
}

static VIDEO: OnceLock<VideoNonces> = OnceLock::new();

/// Read the fixed-width private pipe prefix emitted by Electron. Return the
/// local storage key to the owner of the account stores.
pub async fn read<R: AsyncRead + Unpin>(input: &mut R) -> std::io::Result<Zeroizing<[u8; 32]>> {
    let mut magic = [0; 8];
    input.read_exact(&mut magic).await?;
    if &magic != b"TGBOOT01" {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "Invalid bootstrap version",
        ));
    }
    let mut storage = Zeroizing::new([0; 32]);
    input.read_exact(storage.as_mut()).await?;
    let mut nonces = VideoNonces {
        presentation: [0; 16],
        encoded: [0; 32],
    };
    input.read_exact(&mut nonces.presentation).await?;
    input.read_exact(&mut nonces.encoded).await?;
    VIDEO
        .set(nonces)
        .map_err(|_| std::io::Error::other("Duplicate desktop bootstrap"))?;
    Ok(storage)
}

pub(crate) fn presentation_nonce() -> Option<[u8; 16]> {
    VIDEO.get().map(|keys| keys.presentation)
}

pub(crate) fn encoded_video_nonce() -> Option<[u8; 32]> {
    VIDEO.get().map(|keys| keys.encoded)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn reads_exactly_the_bootstrap_prefix_before_commands() {
        assert!(read(&mut b"bad magic".as_slice()).await.is_err());
        assert!(read(&mut b"TGBOOT01short".as_slice()).await.is_err());
        let frame = [
            b"TGBOOT01".as_slice(),
            &[1; 32],
            &[2; 16],
            &[3; 32],
            b"{}\n",
        ]
        .concat();
        let mut input = frame.as_slice();
        assert_eq!(
            *read(&mut input).await.expect("complete bootstrap"),
            [1; 32]
        );
        assert_eq!(presentation_nonce(), Some([2; 16]));
        assert_eq!(encoded_video_nonce(), Some([3; 32]));
        assert_eq!(input, b"{}\n");
    }
}
